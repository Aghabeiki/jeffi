# unbash (vendored)

Bash parser used by the guard's command classifier (`src/guard/classify.ts`).

- Source: npm `unbash@5.0.0` (https://github.com/webpro-nl/unbash), `dist/` copied unmodified, plus `LICENSE` (ISC).
- npm integrity: `sha512-RYNm/ISFtflWpIcXTPHHLJZ0mqzInav+L9ke9PcL+hHsSf9+Fd/syPb614Mlqs/O3AYgjnvxDOFl0a+zVqi1/w==`
- Why vendored: a safety gate's parser should not change under us. Pure ESM, zero dependencies, synchronous.
- To update: review and download the versioned npm tarball, update the version and integrity above,
  copy `package/dist/*.js`, `package/dist/*.d.ts` and `package/LICENSE` into this directory without the
  `package/` or `dist/` prefixes, then run `npx vitest run test/guard` from `packages/server`.
