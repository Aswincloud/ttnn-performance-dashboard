// ESLint 9 flat config. Three scopes, because this repo runs code in three very
// different runtimes:
//   - src/      → browser + React (JSX)
//   - worker/   → Cloudflare Workers (service-worker-ish globals, no DOM)
//   - *.config  → Node build tooling
//
// Philosophy: catch real bugs (undeclared vars, bad hook usage), stay quiet on
// style — Prettier owns formatting, so ESLint shouldn't bikeshed it.

import js from '@eslint/js';
import globals from 'globals';
import react from 'eslint-plugin-react';
import reactHooks from 'eslint-plugin-react-hooks';

export default [
  // Never lint build output, deps, or vendored data.
  {
    ignores: ['dist/', 'node_modules/', '.wrangler/', 'data/', 'public/data/'],
  },

  js.configs.recommended,

  // Frontend: React components and utils.
  {
    files: ['src/**/*.{js,jsx}'],
    plugins: { react, 'react-hooks': reactHooks },
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: { ...globals.browser },
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
    settings: { react: { version: 'detect' } },
    rules: {
      ...react.configs.recommended.rules,
      ...reactHooks.configs.recommended.rules,
      // New JSX transform — React needn't be in scope to use JSX.
      'react/react-in-jsx-scope': 'off',
      'react/prop-types': 'off', // no prop-types in this codebase by choice
      // Allow intentionally-unused args/vars prefixed with _.
      'no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      // The two rules below are advisory, React-Compiler-oriented checks added in
      // eslint-plugin-react-hooks 7.1. They flag intentional, working patterns in
      // this codebase (modals resetting form state on open; small inner render
      // helpers like SortableHeader/LoadingState that close over local state).
      // Hoisting/refactoring those is out of scope for a hygiene pass and carries
      // behavior risk, so they warn — visible, not CI-blocking. The genuinely
      // important react-hooks/rules-of-hooks stays an error (it catches real hook
      // ordering bugs, like the conditional useMemo fixed in this change).
      'react-hooks/set-state-in-effect': 'warn',
      'react-hooks/static-components': 'warn',
    },
  },

  // Cloudflare Worker: no DOM, but has fetch/crypto/console and the service
  // worker globals. Uses ESM.
  {
    files: ['worker/**/*.js'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: { ...globals.worker, ...globals.serviceworker },
    },
    rules: {
      'no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
    },
  },

  // Worker unit tests run under `node --test` (Node has fetch/Request/Response).
  {
    files: ['test/**/*.js'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: { ...globals.node },
    },
  },

  // Playwright specs run in Node, but callbacks handed to addInitScript /
  // evaluate execute in the page, so both sets of globals are legitimate.
  {
    files: ['e2e/**/*.js'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: { ...globals.node, ...globals.browser },
    },
  },

  // Build tooling at the repo root runs in Node.
  {
    files: ['*.config.js'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: { ...globals.node },
    },
  },
];
