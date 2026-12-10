import type { RouteRegistrar } from '../app.js';
import type { AddonController } from '../controllers/addon-controller.js';
import { registerAddonRoutes } from './addon-routes.js';
import { actorOf } from './auth-prehandler.js';

/**
 * The add-ons for a signed-in member (REQ-653), with RELAY_BYOK on. The route table lets an
 * editor in and no API key; the limits count per session and address, as the demo's count per visitor and address.
 */
export function addonPlatformRoutes(controller: AddonController): RouteRegistrar {
  return (app) => {
    registerAddonRoutes(app, controller, {
      base: '/addons',
      tag: 'ai',
      who: (req) => {
        const actor = actorOf(req);
        switch (actor?.kind) {
          // Per session, not per user: on the hosted trial every grader signs in as the one
          // demo account, and a per-user count would let one of them use up everyone's hour.
          case 'session':
            return `session:${actor.sessionId}`;
          case 'api_key':
            return `key:${actor.keyId}`;
          case 'demo_token':
          case undefined:
            return 'demo-token';
        }
      },
    });
  };
}
