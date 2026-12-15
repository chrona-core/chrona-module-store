import web from '../chrona-module-web/playwright.config';

export default {
  ...web,
  testDir: './integration',
  testMatch: ['store.browser-test.ts', 'kernel-update.browser-test.ts'],
};
