/**
 * The console's bundle budget (REQ-088, REQ-244). Vite's build reads the lazy groups to put
 * their modules in named chunks, and `pnpm check:bundle` reads the numbers to hold the build
 * to them. Raising a number needs a D-entry with the measurements that justify it.
 *
 * Plain TypeScript with only erasable syntax, so Node runs it as is from the checker script.
 */

/** What index.html loads before any lazy import, gzipped. */
export const INITIAL_BUDGET_KB = 200;

export interface LazyGroup {
  /** The chunk's name: its files are `assets/<name>-<hash>.js`. */
  readonly name: string;
  /** The group's own gzipped budget, or null when only "never in the first load" applies. */
  readonly budgetKb: number | null;
  /**
   * Path fragments: a module whose path contains one, after a slash, belongs to the group. A
   * `node_modules/` fragment names a package; any other names console source, and never matches
   * a file inside a package.
   */
  readonly modules: readonly string[];
}

/**
 * Code that only some routes need, kept out of the first load. Builder: the canvas (React Flow
 * and dagre), the builder code and the read-only graph view built from it (REQ-249, REQ-315).
 * Charts: the overview's runs chart (REQ-248), drawn in SVG without a library (D-412); uPlot's path
 * stays listed in case a later chart brings it. motion's Tier 3 joins the builder group with
 * REQ-350, which brings the package.
 */
export const LAZY_GROUPS: readonly LazyGroup[] = [
  {
    name: 'builder',
    budgetKb: 200,
    modules: [
      'node_modules/@xyflow/',
      'node_modules/dagre/',
      'node_modules/@dagrejs/',
      // React Flow's own dependencies, which only the canvas reaches.
      'node_modules/d3-',
      'node_modules/zustand/',
      'node_modules/classcat/',
      // Cron fire times for the trigger setup (REQ-329); only the builder reads them.
      'node_modules/croner/',
      'src/builder/',
      'src/graph/',
      // The builder's Simulation panel (REQ-335): only the builder page loads it.
      'src/simulator/',
    ],
  },
  { name: 'support-desk', budgetKb: null, modules: ['src/routes/support-desk/'] },
  // The hosted trial page (REQ-486): only a visitor at #/try loads it.
  { name: 'try', budgetKb: null, modules: ['src/routes/try/'] },
  { name: 'charts', budgetKb: null, modules: ['node_modules/uplot/', 'src/charts/'] },
  // The platform operator's pages (REQ-780, REQ-781): only an operator opens them; the shell's
  // link needs nothing but src/api/operator-probe.ts.
  {
    name: 'operator',
    budgetKb: null,
    modules: [
      'src/routes/operator/',
      'src/api/operator.ts',
      'src/hooks/use-operator.ts',
      'src/app/operator-limits.ts',
    ],
  },
];

/** A group's built chunk: `<name>-<8-character hash>.js`, so a module's own name can't pass. */
export function isGroupChunk(file: string, name: string): boolean {
  const base = file.split('/').pop() ?? '';
  return new RegExp(`^${name}-[A-Za-z0-9_-]{8}\\.js$`).test(base);
}

/** The lazy group a module belongs to, by its path, or null when it belongs to none. */
export function lazyGroupOf(id: string): string | null {
  const path = id.replaceAll('\\', '/');
  const inPackage = path.includes('/node_modules/');
  const group = LAZY_GROUPS.find((g) =>
    g.modules.some((m) => path.includes(`/${m}`) && (m.startsWith('node_modules/') || !inPackage)),
  );
  return group === undefined ? null : group.name;
}
