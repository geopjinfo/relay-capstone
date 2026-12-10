import { Outlet, useRouter } from '@tanstack/react-router';
import { useQueryClient } from '@tanstack/react-query';
import {
  createContext,
  lazy,
  Suspense,
  use,
  useEffect,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
  type JSX,
} from 'react';
import { useApi } from '../api/api-context.js';
import { notifyRunEventSignOut } from '../api/run-events.js';
import { probeSession } from '../api/session-probe.js';
import type { SessionStore } from '../api/session-store.js';
import { AppShell, EnvironmentBadge, type NavItem } from '../components/app-shell.js';
import {
  ChartColumn,
  CircleQuestionMark,
  ICON,
  FlaskConical,
  Globe,
  House,
  LayoutTemplate,
  List,
  Play,
  Plug,
  Puzzle,
  ScrollText,
  Settings,
  UserCheck,
  Workflow,
} from '../components/icons.js';
import { Button, buttonClass } from '../components/button.js';
import { PageErrorBoundary } from '../components/error-boundary.js';
import {
  useAiRequestsNav,
  useAiEvalsNav,
  useAiAddonsNav,
  useAiUsageNav,
  useBootFlags,
  multiTenancyEnabled,
  useProfile,
  useTemplatesNav,
} from '../hooks/use-profile.js';
import { useOperatorNav } from '../hooks/use-operator-nav.js';
import { useToken } from '../hooks/use-token.js';
import { clearRunLink, handleSkippedTransitions, nameRunLink } from '../motion/transitions.js';
import { SignInPage } from '../routes/sign-in-page.js';
import { SetupGate } from '../routes/setup-context.js';
import { TokenPage } from '../routes/token-page.js';
import { LiveIndicator } from '../components/live-indicator.js';
import { AnnouncerProvider } from './announcer.js';
import { useCurrentRoute } from './current-route.js';
import { KeyboardShortcuts } from './keyboard-shortcuts.js';
import { SectionBoundary } from '../components/section-boundary.js';
import { ViewShortcut } from './view-shortcut.js';
import { defaultViewFor } from './view.js';
import { LiveProvider } from './live.js';
import { clearFreshSignIn } from './fresh-sign-in.js';
import { takePendingInvite } from './pending-invite.js';
import { moveCacheToWorkspace } from './query-client.js';
import { barTitleFor, sectionOf, titleFor } from './page-title.js';
import { hrefFor } from './router.js';
import {
  confirmLeavingDuringKeyCreation,
  confirmLeavingDuringWebhookIssuance,
  setDefaultView,
} from './settings.js';

// Base UI's menu and its positioning code only matter once someone is signed in, so they load
// after the first paint instead of with every page (REQ-244 budget).
const UserMenu = lazy(async () => {
  const m = await import('../components/user-menu.js');
  return { default: m.UserMenu };
});

const OrgSwitcher = lazy(async () => {
  const m = await import('../components/org-switcher.js');
  return { default: m.OrgSwitcher };
});

const HelpMenu = lazy(async () => {
  const m = await import('../components/help-menu.js');
  return { default: m.HelpMenu };
});

/** The org and workspace menu, on multi-tenant installs only (REQ-731). */
function SwitcherSlot(): JSX.Element | null {
  const boot = useBootFlags();
  const { workspace } = useApi();
  const cache = useQueryClient();
  const multi = multiTenancyEnabled(boot);
  // Outside multi mode nothing may pick a workspace, so a leftover pick is dropped.
  useEffect(() => {
    if (boot !== undefined && !multi) {
      if (workspace !== undefined && workspace.get() !== null) {
        workspace.clear();
        moveCacheToWorkspace(cache, null);
      }
      clearFreshSignIn();
    }
  }, [boot, multi, workspace, cache]);
  if (!multi) return null;
  return (
    <SectionBoundary fallback="The workspace menu couldn’t load. Reload the page to use it.">
      <Suspense fallback={null}>
        <OrgSwitcher />
      </Suspense>
    </SectionBoundary>
  );
}

/** The session store the shell gates on, provided by `App`. */
export const SessionsContext = createContext<SessionStore | null>(null);

/** The badge for a signed-in session; mounted only then, so token tabs never ask (REQ-241). */
function SessionEnvironment(): JSX.Element | null {
  const profile = useProfile();
  return profile === null ? null : <EnvironmentBadge profile={profile} />;
}

function useSession(sessions: SessionStore) {
  return useSyncExternalStore(sessions.subscribe, sessions.get);
}

/**
 * The root route's component: gates on a token or a session, then frames the matched page in
 * the app shell (REQ-241). The page itself comes from the router's `<Outlet />` (REQ-243).
 */
export function Shell(): JSX.Element {
  const { client, tokens } = useApi();
  const sessions = use(SessionsContext);
  if (sessions === null) throw new Error('Shell needs a SessionsContext');
  const router = useRouter();
  const token = useToken();
  const session = useSession(sessions);
  const signedIn = token === null && session.status === 'signed_in';
  const route = useCurrentRoute(signedIn);
  const aiNav = useAiRequestsNav(signedIn);
  const usageNav = useAiUsageNav(signedIn);
  const evalsNav = useAiEvalsNav(signedIn);
  const addonsNav = useAiAddonsNav(signedIn);
  const templatesNav = useTemplatesNav(signedIn);
  const operatorNav = useOperatorNav(signedIn);
  const role =
    token === null && session.status === 'signed_in' ? session.session.workspace_role : undefined;
  // Before paint, so a viewer's first page never flashes in the Developer view. A token tab has
  // no role and stays on the brand default (REQ-359).
  useLayoutEffect(() => {
    setDefaultView(defaultViewFor(role));
  }, [role]);
  // A token that disappears without a sign-out was refused by the api (401).
  const [previous, setPrevious] = useState(token);
  const [expired, setExpired] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [signOutFailed, setSignOutFailed] = useState(false);
  const queryClient = useQueryClient();
  if (previous !== token) {
    setPrevious(token);
    if (token === null) setExpired(true);
  }

  // Asked once, only when the tab starts without a token. A tab that holds one is a token tab
  // for good, so its calls, a refused token's included, are exactly v1's.
  useEffect(() => {
    if (session.status !== 'checking') return;
    if (token !== null) {
      sessions.set({ status: 'token_only' });
      return;
    }
    // Aborted on cleanup, so StrictMode's second mount or an unmount leaves no call behind.
    const abort = new AbortController();
    void probeSession(client, abort.signal).then((state) => {
      if (!abort.signal.aborted) sessions.set(state);
    });
    return () => {
      abort.abort();
    };
  }, [client, sessions, token, session.status]);

  // An OIDC enrolment refusal must stay visible even when the browser still has an old cookie.
  const enrolmentRefused = route.name === 'sign_in' && route.error === 'totp_enrolment_required';
  const inConsole = token !== null || (signedIn && !enrolmentRefused);

  useEffect(() => {
    const outside =
      session.status === 'signed_out' || enrolmentRefused ? 'Sign in · Relay' : 'API token · Relay';
    document.title = inConsole ? titleFor(route) : outside;
  }, [enrolmentRefused, inConsole, route, session.status]);
  // The clicked run link carries the run's id into the run page's heading (REQ-351).
  useEffect(() => {
    document.addEventListener('click', nameRunLink, true);
    const unsubscribe = router.subscribe('onResolved', clearRunLink);
    const restore = handleSkippedTransitions();
    return () => {
      document.removeEventListener('click', nameRunLink, true);
      unsubscribe();
      restore();
    };
  }, [router]);
  useEffect(() => {
    if (inConsole && route.name === 'sign_in' && !window.location.hash.startsWith('#/invite/')) {
      // A session lands on its overview (REQ-248); a token tab on v1's list.
      void router.navigate({ to: signedIn ? '/' : '/workflows', replace: true });
    }
  }, [inConsole, route.name, router, signedIn]);

  const tokenPage = (
    <TokenPage
      expired={expired}
      onSubmit={(value) => {
        setExpired(false);
        tokens.set(value);
      }}
    />
  );

  if (token === null) {
    // Until the api answers, and on an api without sign-in, the v1 token prompt.
    if (session.status === 'checking' || session.status === 'token_only') return tokenPage;
    if (!inConsole) {
      return (
        <SignInPage
          methods={session.methods}
          ended={!enrolmentRefused && session.status === 'signed_out' && session.ended}
          error={route.name === 'sign_in' ? route.error : null}
          onSignedIn={(view, runEventSession) => {
            // An invite waiting on this sign-in opens next (D-2127). It lives outside the
            // router, so the address moves first and the sign-in redirect below stands aside.
            const invite = takePendingInvite();
            if (invite !== null) window.location.hash = `#/invite/${encodeURIComponent(invite)}`;
            sessions.set({
              status: 'signed_in',
              methods: session.methods,
              session: view,
              runEventSession,
            });
            if (invite === null && route.name === 'sign_in') {
              void router.navigate({ to: '/', replace: true });
            }
          }}
          onUseToken={() => {
            sessions.set({ status: 'token_only' });
            if (route.name === 'sign_in') void router.navigate({ to: '/workflows', replace: true });
          }}
        />
      );
    }
  }

  const userName =
    session.status === 'signed_in'
      ? session.session.user.display_name?.trim() || session.session.user.email
      : '';
  const user =
    token !== null ? (
      <>
        <span className="text-sm text-fg-muted">API token</span>
        <Button
          variant="secondary"
          onClick={() => {
            setExpired(false);
            setPrevious(null);
            tokens.clear();
          }}
        >
          Forget token
        </Button>
      </>
    ) : session.status === 'signed_in' ? (
      <>
        <SwitcherSlot />
        {/* A Help chunk that won't load (an old tab after a deploy) costs the button only. */}
        <SectionBoundary fallback="Help couldn’t load. Reload the page to use it.">
          <Suspense
            fallback={
              <span className={buttonClass('secondary', 'gap-1.5')}>
                <CircleQuestionMark {...ICON} size={16} />
                <span className="max-sm:sr-only">Help</span>
              </span>
            }
          >
            <HelpMenu />
          </Suspense>
        </SectionBoundary>
        <Suspense
          fallback={
            <span
              className={buttonClass('secondary', 'max-w-60 break-all text-left max-sm:max-w-28')}
            >
              <span className="min-w-0 max-sm:truncate">{userName}</span>
            </span>
          }
        >
          <UserMenu
            name={userName}
            signingOut={signingOut}
            onSignOut={() => {
              if (
                route.name === 'settings' &&
                ((route.page === 'api-keys' && !confirmLeavingDuringKeyCreation(queryClient)) ||
                  (route.page === 'outbound-webhooks' &&
                    !confirmLeavingDuringWebhookIssuance(queryClient)))
              )
                return;
              const methods = session.methods;
              setSigningOut(true);
              setSignOutFailed(false);
              // Polls stop first, so a late 401 can't read as the session having ended.
              void queryClient.cancelQueries();
              // The cookie is HttpOnly, so only the api can end it: signed out only once it has,
              // or the next person at this browser would be let back in on a reload.
              client
                .request('/auth/logout', { method: 'POST', cookieOnly: true })
                .then(() => {
                  sessions.set({ status: 'signed_out', methods, ended: false });
                  notifyRunEventSignOut(session.runEventSession);
                })
                .catch(() => {
                  setSignOutFailed(true);
                })
                .finally(() => {
                  setSigningOut(false);
                });
            }}
          />
        </Suspense>
      </>
    ) : null;

  const section = sectionOf(route);
  // Grouped as in the app preview (D-1983): the everyday sections, then Build, AI and Admin.
  const nav: NavItem[] = [
    // The overview is a v2 page (REQ-248): a token tab's nav and home stay v1's.
    ...(signedIn
      ? [
          {
            label: 'Overview',
            href: hrefFor({ name: 'overview' }),
            current: section === 'overview',
            icon: House,
          },
        ]
      : []),
    {
      label: 'Workflows',
      href: hrefFor({ name: 'workflows' }),
      current: section === 'workflows',
      icon: Workflow,
    },
    {
      label: 'Runs',
      href: hrefFor({ name: 'runs', workflowId: null }),
      current: section === 'runs',
      icon: Play,
    },
    {
      label: 'Approvals',
      href: hrefFor({ name: 'approvals' }),
      current: section === 'approvals',
      icon: UserCheck,
    },
    // v2 pages only for a signed-in session, so a token tab's nav stays v1's (REQ-257).
    ...(signedIn
      ? [
          // Only where the api serves templates: production with RELAY_TEMPLATES on (REQ-342).
          ...(templatesNav
            ? [
                {
                  label: 'Templates',
                  href: hrefFor({ name: 'templates' }),
                  current: section === 'templates',
                  icon: LayoutTemplate,
                  group: 'Build',
                },
              ]
            : []),
          {
            label: 'Integrations',
            href: hrefFor({ name: 'integrations' }),
            current: section === 'integrations',
            icon: Plug,
            group: 'Build',
          },
          // Only where the api serves the log: production with RELAY_AI_GATEWAY on (REQ-419).
          ...(aiNav
            ? [
                {
                  label: 'AI requests',
                  href: hrefFor({ name: 'ai_requests' }),
                  current: route.name === 'ai_requests',
                  icon: List,
                  group: 'AI',
                },
              ]
            : []),
          // Only where the api serves spend: production with RELAY_COST_LEDGER on (REQ-418).
          ...(usageNav
            ? [
                {
                  label: 'AI usage',
                  href: hrefFor({ name: 'ai_usage' }),
                  current: route.name === 'ai_usage',
                  icon: ChartColumn,
                  group: 'AI',
                },
              ]
            : []),
          // Only where the api serves suites: production with RELAY_EVAL_SUITES on (REQ-283).
          ...(evalsNav
            ? [
                {
                  label: 'AI evals',
                  href: hrefFor({ name: 'ai_evals' }),
                  current: route.name === 'ai_evals',
                  icon: FlaskConical,
                  group: 'AI',
                },
              ]
            : []),
          // Only where the api offers them: production with RELAY_BYOK on (REQ-653).
          ...(addonsNav
            ? [
                {
                  label: 'AI add-ons',
                  href: hrefFor({ name: 'ai_addons' }),
                  current: route.name === 'ai_addons',
                  icon: Puzzle,
                  group: 'AI',
                },
              ]
            : []),
          {
            label: 'Audit log',
            href: hrefFor({ name: 'audit' }),
            current: section === 'audit',
            icon: ScrollText,
            group: 'Admin',
          },
          {
            label: 'Settings',
            href: hrefFor({ name: 'settings', page: 'admin' }),
            current:
              route.name === 'settings' && route.page !== 'appearance' && route.page !== 'account',
            icon: Settings,
            group: 'Admin',
          },
          // Only for a platform operator on a multi-mode install (REQ-780, D-2237).
          ...(operatorNav
            ? [
                {
                  label: 'Operator',
                  href: hrefFor({ name: 'operator_orgs' }),
                  current: section === 'operator',
                  icon: Globe,
                  group: 'Admin',
                },
              ]
            : []),
        ]
      : []),
  ];

  // Keyed by route, so moving to another page clears a caught error.
  const page = (
    <PageErrorBoundary key={JSON.stringify(route)}>
      <Outlet />
    </PageErrorBoundary>
  );
  const shell = (
    <AppShell
      nav={nav}
      // Only a signed-in session asks for the badge: token tabs keep exactly v1's calls.
      environment={
        signedIn ? (
          <>
            <SessionEnvironment />
            <LiveIndicator />
          </>
        ) : null
      }
      user={user}
      // The top bar names the page for a session; a token tab keeps v1's bar (D-2282).
      title={signedIn ? barTitleFor(route) : undefined}
      // Only a session gets the builder; a token tab's notice keeps the frame (REQ-315).
      focus={signedIn && route.name === 'builder'}
    >
      {signOutFailed && <p role="alert">Couldn&apos;t sign out. Try again.</p>}
      {signedIn ? (
        <SetupGate methods={session.methods} session={session.session}>
          {page}
        </SetupGate>
      ) : (
        page
      )}
    </AppShell>
  );
  // Adaptive polling, the pause and the announcer are v2's; a token tab polls exactly like v1.
  return signedIn ? (
    <LiveProvider
      key={session.runEventSession}
      session={session.runEventSession}
      onSessionEnded={sessions.ended}
    >
      <AnnouncerProvider>
        <ViewShortcut />
        {shell}
        <KeyboardShortcuts nav={nav} />
      </AnnouncerProvider>
    </LiveProvider>
  ) : (
    shell
  );
}
