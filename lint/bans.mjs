// Spec: https://docs.ideaplaces.com/way-of-working/checks-over-prose (each message starts with its ban id)
const CODE = ['**/*.ts', '**/*.tsx', '**/*.mjs', '**/*.cjs'];
const TESTS = ['tests/**', '**/*.test.ts', '**/*.test.tsx', 'src/lib/test/**'];
const BETWEEN_WORDS = '[\\w,.)!?] ?[\u2013\u2014] ?[\\w(]';

export const BANS = [
  {
    id: 'no-then',
    files: CODE,
    ignores: [],
    selectors: ['CallExpression[callee.property.name=/^(then|finally)$/]'],
    message:
      'a .then or .finally chain hides the order things fail in, and the next agent copies it. Write async/await with try/catch/finally around the awaits (engineering standard, async-conventions.md). A deliberate fire and forget may keep one .catch that logs.',
  },
  {
    id: 'no-dash',
    files: CODE,
    ignores: TESTS,
    selectors: [`Literal[value=/${BETWEEN_WORDS}/]`, `TemplateElement[value.raw=/${BETWEEN_WORDS}/]`, `JSXText[value=/${BETWEEN_WORDS}/]`],
    message:
      'an em or en dash between words is the most recognisable tell of machine-written text, and C3 posts these strings to Discord, Slack and the web UI. Rewrite with a comma, a colon or a period, or split the sentence (engineering standard, Writing style). A lone dash shown as an empty value is fine.',
  },
  {
    id: 'no-common-port',
    files: CODE,
    ignores: TESTS,
    selectors: [
      'Property[key.name=/^port$|Port$|^PORT$/] > Literal:matches([value=3000], [value=8000], [value=8080])',
      'Property[key.value=/^port$|Port$|^PORT$/] > Literal:matches([value=3000], [value=8000], [value=8080])',
      'VariableDeclarator[id.name=/^port$|Port$|^PORT$/] > Literal:matches([value=3000], [value=8000], [value=8080])',
      "VariableDeclarator[id.name=/^port$|Port$|^PORT$/] > LogicalExpression > Literal:matches([value=3000], [value=8000], [value=8080])",
      "LogicalExpression[left.property.name='PORT'] > Literal:matches([value=3000], [value=8000], [value=8080])",
    ],
    message:
      'ports 3000, 8000 and 8080 are what every other dev server on the machine picks first, so two services fight over them and one dies at boot. Pick a free port in 5000 to 9999 and record it in CLAUDE.md (engineering standard, Port assignment).',
  },
];

function banRule({ id, selectors, message }) {
  return {
    meta: { type: 'problem', schema: [] },
    create(context) {
      const report = (node) => context.report({ node, message: `${id}: ${message}` });
      return Object.fromEntries(selectors.map((selector) => [selector, report]));
    },
  };
}

const plugin = { rules: Object.fromEntries(BANS.map((ban) => [ban.id, banRule(ban)])) };

export const banConfigs = BANS.map((ban) => ({
  files: ban.files,
  ignores: ban.ignores,
  plugins: { ban: plugin },
  rules: { [`ban/${ban.id}`]: 'error' },
}));
