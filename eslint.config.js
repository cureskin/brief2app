import js from '@eslint/js';
import globals from 'globals';

export default [
  // workflows/ use the Workflow-tool dialect (top-level return); syntax-checked in test/workflows.test.mjs
  { ignores: ['node_modules/', 'coverage/', 'workflows/'] },
  js.configs.recommended,
  {
    files: ['**/*.mjs', '**/*.js'],
    languageOptions: { ecmaVersion: 2024, sourceType: 'module', globals: { ...globals.node } },
    rules: {
      'no-unused-vars': ['error', { argsIgnorePattern: '^_', caughtErrors: 'none' }],
      'no-empty': ['error', { allowEmptyCatch: true }],
    },
  },
];
