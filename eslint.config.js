import js from '@eslint/js';
import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist/**', 'node_modules/**', '.local/**', '.netlify/**', 'coverage/**', 'playwright-report/**', 'test-results/**', 'supabase/.temp/**', 'supabase/functions/worker/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.{ts,tsx,mts}'],
    languageOptions: { ecmaVersion: 2023, sourceType: 'module', globals: { ...globals.node, ...globals.browser } },
    plugins: { 'react-hooks': reactHooks },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'error',
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports' }],
      eqeqeq: ['error', 'always'],
      'no-console': 'error',
      'no-eval': 'error',
      'no-implied-eval': 'error',
      'no-new-func': 'error',
      'no-restricted-globals': ['error', { name: 'localStorage', message: 'Nothing is kept in browser storage.' }, { name: 'sessionStorage', message: 'Nothing is kept in browser storage.' }, { name: 'indexedDB', message: 'Nothing is kept in browser storage.' }],
      'no-restricted-properties': ['error',
        { object: 'window', property: 'localStorage', message: 'Nothing is kept in browser storage.' },
        { object: 'window', property: 'sessionStorage', message: 'Nothing is kept in browser storage.' },
        { property: 'innerHTML', message: 'Render text through React, never as markup.' },
        { property: 'outerHTML', message: 'Render text through React, never as markup.' }],
      'no-restricted-syntax': ['error',
        { selector: "JSXAttribute[name.name='dangerouslySetInnerHTML']", message: 'Render text through React, never as markup.' },
        { selector: "JSXAttribute[name.name='style']", message: 'Use a class from styles.css; the content security policy forbids inline styles.' }],
    },
  },
  {
    // Tests and local tooling may print and may use loose typing for fixtures.
    files: ['tests/**', 'scripts/**', 'supabase/functions/**'],
    rules: { 'no-console': 'off', '@typescript-eslint/no-explicit-any': 'off' },
  },
);
