import tseslint from "typescript-eslint";
import reactHooks from "eslint-plugin-react-hooks";

// Minimal, high-signal: only rules that catch real bugs and that we block on. Style is not linted.
// @typescript-eslint/no-floating-promises was measured at ~45 s over the repo (full type information); it is left out to keep lint under 6 s.
export default tseslint.config(
	{ ignores: ["**/dist/**", "**/node_modules/**", "gatekeeper/**", "third_party/**", "run/**", "rig/**", "packages/server/src/guard/vendor/**", "**/test-results/**", "**/playwright-report/**", "**/screenshots/**", "**/screens/**"] },
	{
		files: ["packages/*/src/**/*.{ts,tsx}", "architecture/**/*.ts", "scripts/**/*.ts"],
		languageOptions: {
			parser: tseslint.parser,
		},
		linterOptions: { reportUnusedDisableDirectives: "off" },
		rules: {
			"no-empty": ["error", { allowEmptyCatch: false }],
			"no-debugger": "error",
			"no-constant-binary-expression": "error",
		},
	},
	{
		files: ["packages/web/src/**/*.{ts,tsx}"],
		plugins: { "react-hooks": reactHooks },
		rules: { "react-hooks/rules-of-hooks": "error" },
	},
);
