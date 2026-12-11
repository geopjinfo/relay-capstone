import {
  BillingChangeRequest,
  BillingCheckoutRequest,
  BillingPreview,
  BillingPreviewRequest,
  BillingPrices,
  BillingRedirect,
  BillingState,
  ErrorBody,
  NoBody,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { BillingController } from '../controllers/billing-controller.js';
import { toErrorResult } from '../controllers/http-result.js';
import { auditSourceFor } from './audit-source.js';
import { actorOf } from './auth-prehandler.js';
import { sendResult } from './send-result.js';

const ERRORS = {
  400: ErrorBody,
  401: ErrorBody,
  403: ErrorBody,
  404: ErrorBody,
  413: ErrorBody,
  415: ErrorBody,
  429: ErrorBody,
  500: ErrorBody,
  503: ErrorBody,
} as const;

// Paying is a person's decision: the demo token and keys are refused even where they'd pass.
const sessionRequired = toErrorResult({
  code: 'forbidden',
  message: 'Billing requires a signed-in owner session',
});

/**
 * The org's Stripe billing (REQ-771 part three, D-2077): production with RELAY_BILLING and a
 * Stripe secret key, org owners only. Checkout and the Portal answer a Stripe-hosted URL for the
 * browser; the plan itself changes only when Stripe's webhook says so.
 */
export function billingRoutes(controller: BillingController): RouteRegistrar {
  return (app) => {
    app.get(
      '/billing',
      {
        schema: {
          tags: ['billing'],
          description: "The organization's subscription status as Stripe last reported it.",
          response: { 200: BillingState, ...ERRORS },
        },
      },
      async (req, reply) => {
        if (actorOf(req)?.kind !== 'session') return sendResult(reply, sessionRequired);
        return sendResult(reply, await controller.get());
      },
    );
    app.post(
      '/billing/checkout',
      {
        schema: {
          tags: ['billing'],
          description:
            'Starts a Stripe Checkout for a paid plan and answers its URL. Refused while the ' +
            'organization already has a live subscription.',
          body: BillingCheckoutRequest,
          response: { 200: BillingRedirect, ...ERRORS },
        },
      },
      async (req, reply) => {
        if (actorOf(req)?.kind !== 'session') return sendResult(reply, sessionRequired);
        return sendResult(reply, await controller.checkout(req.body, req.log, auditSourceFor(req)));
      },
    );
    app.post(
      '/billing/portal',
      {
        schema: {
          tags: ['billing'],
          description: "Opens the Stripe Customer Portal for the organization's customer.",
          response: { 200: BillingRedirect, ...ERRORS },
        },
      },
      async (req, reply) => {
        if (actorOf(req)?.kind !== 'session') return sendResult(reply, sessionRequired);
        return sendResult(reply, await controller.portal(req.log, auditSourceFor(req)));
      },
    );
    // Monthly or yearly (REQ-771 part four, D-2406): the dialog reads the prices, previews the
    // charge, then sends people to Checkout or applies the previewed change.
    app.get(
      '/billing/prices',
      {
        schema: {
          tags: ['billing'],
          description:
            "The self-serve plan's prices per billing interval, and the interval the live " +
            'subscription bills.',
          response: { 200: BillingPrices, ...ERRORS },
        },
      },
      async (req, reply) => {
        if (actorOf(req)?.kind !== 'session') return sendResult(reply, sessionRequired);
        return sendResult(reply, await controller.prices(req.log));
      },
    );
    app.post(
      '/billing/preview',
      {
        schema: {
          tags: ['billing'],
          description:
            'What choosing a plan and billing interval would charge now: the full price for a ' +
            'new subscription, or the prorated amount for moving the live one. Changes nothing.',
          body: BillingPreviewRequest,
          response: { 200: BillingPreview, ...ERRORS },
        },
      },
      async (req, reply) => {
        if (actorOf(req)?.kind !== 'session') return sendResult(reply, sessionRequired);
        return sendResult(reply, await controller.preview(req.body, req.log));
      },
    );
    app.post(
      '/billing/change',
      {
        schema: {
          tags: ['billing'],
          description:
            'Moves the live subscription to the other billing interval at the previewed ' +
            'proration time and invoices the difference at once.',
          body: BillingChangeRequest,
          response: { 204: NoBody, ...ERRORS },
        },
      },
      async (req, reply) => {
        if (actorOf(req)?.kind !== 'session') return sendResult(reply, sessionRequired);
        return sendResult(reply, await controller.change(req.body, req.log, auditSourceFor(req)));
      },
    );
  };
}
