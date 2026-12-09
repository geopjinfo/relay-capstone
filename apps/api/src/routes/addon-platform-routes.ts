import type { RouteRegistrar } from '../app.js';
import type { AddonController } from '../controllers/addon-controller.js';
import { registerAddonRoutes } from './addon-routes.js';
import { actorOf } from './auth-prehandler.js';

/**
 * The add-ons for a signed-in member (REQ-653), with RELAY_BYOK on. The route table lets an
 * editor in and no API key; the limits count per user, as the demo's count per visitor.
 */
export function addonPlatformRoutes(controller: AddonController): RouteRegistrar {
  return (app) =>
    registerAddonRoutes(app, controller, {
      base: '/addons',
      tag: 'ai',
      who: (req) => {
        const actor = actorOf(req);
        switch (actor?.kind) {
          case 'session':
            return `user:${actor.userId}`;
          case 'api_key':
            return `key:${actor.keyId}`;
          default:
            return 'demo-token';
        }
      },
    });
}
