import { ESLint } from 'eslint';
import tseslint from 'typescript-eslint';
import { beforeAll, describe, expect, it } from 'vitest';

const IMPORT_RULE = '@typescript-eslint/no-restricted-imports';
const SYNTAX_RULE = 'no-restricted-syntax';

let eslint: ESLint;
beforeAll(() => {
  eslint = new ESLint({ overrideConfig: tseslint.configs.disableTypeChecked });
});

async function ruleIds(filePath: string, code: string): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath });
  if (!result) throw new Error(`no lint result for ${filePath}`);
  expect(result.messages.filter((m) => m.fatal === true)).toEqual([]);
  return result.messages
    .filter((m) => m.severity === 2)
    .map((m) => m.ruleId ?? '')
    .filter((id) => id === IMPORT_RULE || id === SYNTAX_RULE);
}

// ADR-0005: the motion tiers and the libraries that are banned for CSP or bundle cost.
describe('motion import guard (REQ-349)', () => {
  it.each([
    "import lottie from 'lottie-web';",
    "import { Rive } from '@rive-app/react-canvas';",
    "import { DotLottie } from '@lottiefiles/dotlottie-web';",
    "import gsap from 'gsap';",
    "import { ScrollTrigger } from 'gsap/ScrollTrigger';",
    "import NumberFlow from '@number-flow/react';",
    "import { animate } from 'motion';",
    "import { motion } from 'framer-motion';",
  ])('REQ-349: the console never imports %s', async (code) => {
    expect(await ruleIds('apps/console/src/routes/x.tsx', code)).toContain(IMPORT_RULE);
    expect(await ruleIds('apps/console/src/builder/x.tsx', code)).toContain(IMPORT_RULE);
  });

  it.each([
    "import { LazyMotion, m } from 'motion/react';",
    "import * as m from 'motion/react-m';",
    "import { motion } from 'motion/react-client';",
  ])('REQ-349: %s stays inside the builder and graph chunk', async (code) => {
    expect(await ruleIds('apps/console/src/routes/x.tsx', code)).toContain(IMPORT_RULE);
    expect(await ruleIds('apps/console/src/components/x.tsx', code)).toContain(IMPORT_RULE);
    expect(await ruleIds('apps/console/src/builder/canvas.tsx', code)).toEqual([]);
    expect(await ruleIds('apps/console/src/graph/view.tsx', code)).toEqual([]);
  });

  it.each([
    "import { animate } from 'motion/mini';",
    "import { useAnimate } from 'motion/react-mini';",
  ])('REQ-356: tiers 1 and 2 are imported only inside src/motion: %s', async (code) => {
    expect(await ruleIds('apps/console/src/motion/x.ts', code)).toEqual([]);
    expect(await ruleIds('apps/console/src/components/x.tsx', code)).toContain(IMPORT_RULE);
    expect(await ruleIds('apps/console/src/routes/x.tsx', code)).toContain(IMPORT_RULE);
  });

  it.each([
    [
      'apps/console/src/builder/x.tsx',
      'const a = <AnimatePresence mode="popLayout">{null}</AnimatePresence>;',
    ],
    [
      'apps/console/src/builder/x.tsx',
      "const a = <AnimatePresence mode={'popLayout'}>{null}</AnimatePresence>;",
    ],
    [
      'apps/console/src/routes/x.tsx',
      "const a = createElement(AnimatePresence, { mode: 'popLayout' });",
    ],
    ['apps/console/src/builder/x.tsx', 'const a = <AnimatePresence mode={`popLayout`} />;'],
    [
      'apps/console/src/routes/x.tsx',
      "const a = createElement(AnimatePresence, { 'mode': 'popLayout' });",
    ],
    ['apps/console/src/graph/x.tsx', "const mode = 'popLayout';"],
  ])('REQ-349: AnimatePresence mode="popLayout" is refused in %s', async (file, code) => {
    expect(await ruleIds(file, code)).toContain(SYNTAX_RULE);
  });

  it('REQ-349: mode="wait" is fine', async () => {
    const code = 'const a = <AnimatePresence mode="wait">{null}</AnimatePresence>;';
    expect(await ruleIds('apps/console/src/builder/x.tsx', code)).toEqual([]);
  });
});
