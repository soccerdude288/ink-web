import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import tseslint from 'typescript-eslint'
import { defineConfig, globalIgnores } from 'eslint/config'

export default defineConfig([
  globalIgnores(['dist']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [js.configs.recommended, tseslint.configs.recommended],
    languageOptions: {
      globals: globals.browser,
    },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },
  {
    // React rules apply to app source only: e2e is Playwright (its fixture
    // `use` callback trips rules-of-hooks) and server/ isn't React.
    files: ['src/**/*.{ts,tsx}'],
    extends: [reactHooks.configs.flat.recommended, reactRefresh.configs.vite],
    rules: {
      // Components deliberately co-locate their texture painters, capture
      // poses, and store helpers; the only
      // cost is HMR falling back to a full reload for those modules.
      'react-refresh/only-export-components': 'off',
      // React-Compiler-preview rules. They can't follow idioms this codebase
      // relies on — curried pointer-handler factories, latest-value refs,
      // three.js object mutation, reset-state-in-effect — and fire ~40 false
      // positives against them. Revisit if the compiler is ever adopted.
      'react-hooks/refs': 'off',
      'react-hooks/set-state-in-effect': 'off',
      'react-hooks/immutability': 'off',
      'react-hooks/purity': 'off',
    },
  },
])
