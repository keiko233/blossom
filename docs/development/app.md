# App conventions (TypeScript and React)

Applies to `app/`. Server-side API, data and auth rules are in [API, data and auth](api-data-auth.md); generated files are in [Generated files](generated-files.md).

Statements are **Established** (what the code does today) unless marked **Recommended**.

## Toolchain

- React 19 with the React Compiler enabled (`babel-plugin-react-compiler` through `@rolldown/plugin-babel` in `vite.config.ts`), TanStack Start/Router/Query/Form/Table, Tailwind CSS v4, Vite 8, TypeScript 7, Vitest 5.
- `tsconfig.json` is strict with `noUnusedLocals`, `noUnusedParameters`, `noFallthroughCasesInSwitch` and `verbatimModuleSyntax`. Use `import type` for type-only imports. The `@/*` alias maps to `app/src/*`; prefer it over deep relative paths (same-folder `./` imports are normal).
- **Recommended**: with the compiler on, do not add `useMemo`/`useCallback`/`memo` by default. Add them only for a measured problem or a reason the compiler cannot see (for example a stable identity required by an external API).

## Formatting and lint

Established, from `.oxfmtrc.json` and `.oxlintrc.json` at the repo root:

- Formatter is `oxfmt`: 2-space indent, semicolons, trailing commas, 80 columns, LF. It sorts imports into groups (builtin/external, then `@/` internal, then relative, then styles) and sorts Tailwind classes inside `cn(...)` and `clsx(...)`. `*.gen.*` files are ignored.
- Linter is `oxlint` with a single enabled rule, `no-unused-vars` (error). Passing lint is a low bar; follow the conventions below on top of it.
- `pnpm fmt` and `pnpm lint` run these from the repo root. The pre-commit hook runs them on staged `app/` files (see [Workflow](workflow.md#git-hooks)).

## Layout of `app/src`

| Path                                    | Holds                                                                                                                               |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `routes/`                               | File-based TanStack Router routes. Pathless groups `(admin)`, `(user)`, `(auth)`, `(static)`; `api/` for HTTP handlers.             |
| `routes/**/_modules/`                   | Components, hooks and helpers private to one route. The router ignores `_modules` (`routeFileIgnorePattern`).                       |
| `components/ui/`                        | shadcn-style primitives built on `@base-ui/react` (see `components.json`). Add new primitives here.                                 |
| `components/`                           | Shared, app-specific components (`app-shell/`, `schema-form/`, `charts/`, tables, pagination, …).                                   |
| `query/`                                | Server functions and server-side data access, plus the TanStack Query keys the UI uses. See [API, data and auth](api-data-auth.md). |
| `lib/`                                  | Domain logic, schemas, search/filter helpers, formatting, env. Most unit tests live here.                                           |
| `orpc/`                                 | The agent oRPC router, sing-box config compilation (`orpc/proxy/`), and the MCP router (`orpc/mcp/`).                               |
| `db/`                                   | Drizzle schemas, DB client and driver selection.                                                                                    |
| `hooks/`, `providers/`, `integrations/` | Small shared hooks, context providers, TanStack Query root setup.                                                                   |
| `templates/emails/`                     | react-email templates (`pnpm --filter @blossom/app email:dev` previews them).                                                       |
| `paraglide/`, `route-tree.gen.ts`       | Generated. Do not edit.                                                                                                             |

## Routes and pages

- Put the route file (`index.tsx`, `new.tsx`, `$id.tsx`) in the feature folder, keep it thin, and put page-private pieces in that folder's `_modules/`. Dialogs, toolbars, form pages and `use-*` hooks follow this pattern throughout `(admin)/admin/`.
- Auth and role gating live in the group route's `beforeLoad` (for example `app/src/routes/(admin)/route.tsx` redirects non-admins). Gating in the UI is not a security boundary; the server functions that serve admin data check again with `ensureAdmin()`.
- Routes that should appear in the breadcrumb set `staticData.crumb` (a function returning a translated string), which `AutoBreadcrumb` renders; the admin pages inspected do this.
- **URL-owned UI state:** Do not hold refresh-sensitive navigation state purely in React `useState`. List pages (filters, sort, page) as well as multi-mode pages, wizards/steppers, active tabs, and selected non-secret resource IDs must use validated URL search params (`validateSearch`) or nested routes so refresh, Back/Forward, and shared links preserve where the user is. Put the zod schema and defaults/fallback helpers in `lib/*-search.ts` / `lib/*-filters.ts` with unit tests (for example `lib/user-search.ts`, `lib/server-onboarding-search.ts`), not inline in the page.
  - Omit defaults from the URL (`undefined`), use `.catch(undefined)` on each field so hand-edited links never crash the route, and fall back cleanly when a dependent resource ID is missing or expired (for example a wizard step whose draft ID is absent).
  - Use `replace: false` for meaningful navigation transitions (mode switch, wizard step change, route tab switch) so browser Back/Forward works; use `replace: true` (`resetScroll: false` where appropriate) for fine-grained refinements (filters, sort, selector sync).
  - **Security & hygiene boundary:** Never place secrets (one-time grants, setup tokens, bootstrap commands, private keys, passphrases, ephemeral passwords) or high-churn form field values in URL search params. Store only opaque non-secret IDs (`draft`, `grant`, `server`, `keyId`) in the URL, rehydrate non-secret state from the server on refresh, and show a concise recovery/regenerate state when an ephemeral secret is no longer in memory.
- The pages inspected declare `function RouteComponent(): React.ReactElement`; match that in new pages.
- **Recommended (use TanStack Router features on route pages):** `app/src/router.tsx` configures `setupRouterSsrQueryIntegration`, `defaultPreload: "intent"`, `defaultPreloadStaleTime: 0`, and scroll restoration. For new and refactored routes, leverage the router lifecycle rather than treating routes as bare SPA wrappers:
  - **Guards and typed context (`beforeLoad`):** Run auth/role checks, `throw redirect(...)`, and shared context derivation in `beforeLoad`, and read the derived values in child routes with `Route.useRouteContext()`.
  - **Preloaded data (`loader`, `loaderDeps`, `ensureQueryData`):** Declare search dependencies via `loaderDeps` and await `context.queryClient.ensureQueryData(queryOptions(...))` in `loader` for critical route data, then read it in `RouteComponent` with `useSuspenseQuery` so navigation and intent preloading fetch before render without component-mount waterfalls. Start non-critical secondary data with unawaited `queryClient.prefetchQuery(...)` (consumed via `useQuery`).
  - **Route-level pending, error, and not-found boundaries:** Prefer route-level `pendingComponent` (with `pendingMs`/`pendingMinMs` and layout-matched skeletons from `components/app-shell/skeletons.tsx`), `errorComponent` (resetting via `useQueryErrorResetBoundary()` + `router.invalidate()`), and `notFoundComponent` / `throw notFound()` on the route definition rather than repeating manual `if (isPending)` / `if (error)` branches inside `RouteComponent` on loader-backed pages.
  - **Typed URL state and router hooks:** Use `validateSearch` for URL-owned state (filters, pagination, sorting, modes, wizard steps, active sub-views/tabs, non-secret draft or selected IDs), and read/update route state with `Route.useParams()`, `Route.useSearch()`, `Route.useLoaderData()`, `Route.useNavigate()`, `useMatchRoute()`, and type-safe `<Link>` rather than mirroring URL state in `useState` or reading `window.location`.
  - **Metadata and code splitting:** Use `head()` when a route sets page-specific `<title>`/meta tags, `staticData.crumb` for breadcrumbs, and `.lazy.tsx` / `lazyRouteComponent` to split heavy workbench or chart bundles off the initial route chunk.

## Data fetching and mutations

- Call server functions from `useQuery`/`useMutation`: `queryFn: () => listServers()`, `mutationFn: (id) => deleteServer({ data: { id } })`.
- Query keys that more than one place needs are exported from the owning `query/` module (`SERVERS_QUERY_KEY`). Invalidate with those constants after a mutation.
- **Recommended:** Export shared `queryOptions(...)` factories from `query/` modules (built on those query key constants) so route `loader`s (`ensureQueryData`), components (`useSuspenseQuery`/`useQuery`), and cache invalidations share a single typed key, `queryFn`, and `staleTime`.
- Report outcomes with `toastManager.add({ type, title })` using translated titles. Ask for confirmation of destructive actions with the imperative `Confirm.call({...})` (`components/ui/confirm.tsx`, built on `react-call`); admin layouts mount its host once.
- Show one-time secrets (agent tokens, redeem codes) in the dedicated reveal dialogs rather than in toasts or logs.
- Use `useLockFn` (`hooks/use-lock-fn.ts`) to stop double-submits of an async handler.

## Forms

- Forms use `@tanstack/react-form`. Non-trivial forms get a `use-*-form.ts` hook in `_modules/` that owns default values, the payload mapping and the mutation, and a `*-form-page.tsx` component that renders it (see `servers/_modules/`).
- Validate on the server with the same zod schema the server function uses (schemas for proxy entities live in `orpc/proxy/schema.ts`, etc.). Do not rely on client validation alone.
- `components/schema-form/` renders forms from JSON schema (used for sing-box node settings). Reuse it before building a new schema-driven form.

## Internationalisation

- **Strict rule (no hardcoded UI copy):** Every user-visible string MUST go through Paraglide: `import { m } from "@/paraglide/messages"` then `m.some_key()`. Never hard-code English or Chinese text in JSX, route `staticData.crumb`, workspace/sidebar/mobile-nav labels, `title`/`label`/`description`/`placeholder`/`aria-label`/`sr-only` props, ternary UI states (e.g., `"Enabled" : "Paused"`), toast titles/descriptions, `Confirm.call(...)`, or inline error fallbacks.
- **Backend enums and catalogs:** Never render raw database/API slugs, status strings (`queued`, `running`, `active`, `builtin`), or English server catalog names/descriptions (for example built-in playbooks) directly in the UI. Keep canonical English identifiers/defaults server-side when API/CLI callers need them, and map them to `m.*()` in a UI display helper (for example `lib/automation-display.ts`).
- **Complete sentences & mobile-nav brevity:** Prefer single complete message strings with `{param}` interpolation over stitching `prefix` + `<code>` + `suffix` fragments whose word order breaks across languages (Chinese vs. English). Keep bottom-nav / rail labels short (ideally 2–4 CJK characters or a concise single English word) so narrow mobile viewports do not truncate them (`Autom...`).
- **Locale parity (enforced by test):** Messages live in `app/messages/en.json` (base locale) and `app/messages/zh-cn.json`. Every new key MUST be added to both files in matching logical order with identical `{placeholder}` parameters. Keys are snake_case and prefixed by area (for example `admin_proxies_servers_toast_deleted`). `app/src/lib/i18n-integrity.test.ts` fails `pnpm test` on key/placeholder mismatches, missing built-in playbook translations, hardcoded `crumb` literals, hardcoded workspace nav labels, and hardcoded common action/accessibility labels.
- **Narrow exceptions:** Protocol/technical tokens (`SSH`, `TLS`, `UUID`, `Ed25519`, `--check`, CLI flags, PEM headers), OpenAPI/MCP tool contract metadata (`routes/api/`), shared registry primitives under `components/ui/`, and server-only React Email templates (`templates/emails/`, until locale threading is added) are exempt from Paraglide wrapping.
- The generated `src/paraglide/` is rebuilt by `vite dev`/`vite build` and by `pnpm test`; see [Generated files](generated-files.md).
- `src/server.ts` wraps the Start handler with Paraglide's request middleware, so SSR uses the same locale cookie as the browser and concurrent requests retain separate locales. Cloudflare's `wrangler.jsonc` points to that entry as well.
- Do not match on translated error text to decide behaviour. **Recommended**: throw errors with a stable code or type and branch on that.

## UI composition

- Build on `components/ui/*` and the existing shared components before adding new markup. Use `lucide-react` icons (`XxxIcon` names) and `cn()` from `@/lib/utils` for class merging.
- `FieldDescription` is a Base UI field part and requires a surrounding `Field` or `FormField`; use ordinary text for hints outside a field.
- Document pages use `PageHeader` → optional `PageToolbar` → `PageContent`, with `Table variant="pane"` for dense tables and `Empty` for empty states. First loads render the layout-matched skeletons from `components/app-shell/skeletons.tsx`; `Spinner` is reserved for buttons and toolbar refresh indicators. See [UI design standard](ui-design.md#4-page-chrome-padding-and-sticky-headers) and [loading states](ui-design.md#5-loading-empty-and-error-states).
- The admin shell fills the viewport and admin pages scroll inside its `admin-viewport` container, not the window. A workspace with a context sidebar composes `Workspace`, `WorkspaceSidebar`, `WorkspacePane` and one pane archetype from `components/app-shell/workspace.tsx`: `WorkspaceViewport` for documents (one scroller, `scrollId` scoped to route and resource) or `WorkbenchViewport` + `WorkbenchBar`/`WorkbenchBody`/`WorkbenchCanvas`/`WorkbenchStatusBar` for tools that own their scroll. `PageHeader` must be the viewport's direct child, never inside `PageContent`. The router resets each viewport on new navigations and restores it on Back. The icon activity rail links to the canonical `/admin/servers`, `/admin/networking`, `/admin/access` and `/admin/operations` workspaces; below `md` the floating `AdminMobileNav` carries the same workspaces, and `AdminWorkspaceFrame` replaces its text sidebar with a horizontal section strip. `lib/admin-workspace.ts` owns the activity-rail workspaces and the map from pre-workspace admin URLs to their canonical destinations; the `/admin/$` splat route redirects those paths behind the admin guard, allowlists search params, and resolves node detail to its owning server through `getNodeServerId`.
- Keep server-only imports (`@/db`, `node:*`) out of code that the browser bundles. Shared constants that the client needs are kept beside, not inside, the Drizzle table files for this reason (see the comment at the top of `lib/admin-audit.ts`). Use `createServerFn`/`createServerOnlyFn` at the boundary.
- Read client environment through `lib/env-client.ts`; read server environment through `getServerEnv()` in server-only code (see [API, data and auth](api-data-auth.md#environment) for the few direct `process.env` uses).

## Naming

- Files are kebab-case (`user-search.ts`, `use-server-form.ts`). Components are PascalCase, hooks start with `use`, tests sit next to the module as `*.test.ts`.
- Server functions are verb-first camelCase (`listServers`, `regenerateServerToken`); audit action names are dotted snake_case (`server.regenerate_token`).
