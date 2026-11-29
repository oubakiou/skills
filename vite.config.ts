const generatedIgnorePatterns = [
  'dist/',
  'skills/dataviz-svg/scripts/vl2svg.mjs',
  'skills/imgedit-sharp/scripts/vendor/',
]

export default {
  fmt: {
    ignorePatterns: generatedIgnorePatterns,
    semi: false,
    singleQuote: true,
    trailingComma: 'es5',
  },
  lint: {
    categories: {
      correctness: 'error',
      perf: 'error',
      restriction: 'error',
      style: 'error',
      suspicious: 'error',
    },
    // ビルド成果物はチェック対象外。`vp build` で都度上書きされるため。
    ignorePatterns: generatedIgnorePatterns,
    options: { typeAware: true, typeCheck: true },
    rules: {
      'capitalized-comments': 'off',
      'no-array-reduce': 'off',
      'no-magic-numbers': 'off',
      'number-literal-case': 'off',
      // 1 宣言 1 文の方が diff と blame の粒度が細かく保てるため、宣言の結合を強制しない。
      'one-var': 'off',
      'oxc/no-async-await': 'off',
      'oxc/no-rest-spread-properties': 'off',
      // import の並びは fmt (oxfmt sortImports) が所有する。lint の sort-imports は
      // member 構文順 (none→all→multiple→single) という別アルゴリズムで衝突するため off。
      'sort-imports': 'off',
      'unicorn/no-null': 'off',
    },
  },
  test: {
    exclude: ['**/node_modules/**', '**/.git/**', '.temp/**'],
    // shared/: 共有実装 (sanitize / codex-jsonl) の正本はここでテストする
    // skills/*/scripts/pipe-sanitize*.ts: 各 skill 固有のパイプ処理 (canonical)
    // skills/*/scripts/http-fetch*.ts: direct HTTP fetcher (canonical)
    // .claude/skills/ 側は gh skill install で配布される生成物のため、
    // 正本である skills/ 側を直接テスト対象にし、再インストール忘れによる
    // 回帰検出漏れを防ぐ
    // 各 skill の scripts/sanitize.ts / codex-jsonl.ts は shared/ から自動生成された
    // コピーのため、テストを重複実行しない
    includeSource: [
      'shared/**/*.ts',
      'skills/*/scripts/pipe-sanitize*.ts',
      'skills/*/scripts/merge-summary*.ts',
      'skills/*/scripts/http-fetch*.ts',
      'skills/dataviz-svg/scripts/vl2svg.ts',
      'skills/imgedit-sharp/scripts/edit-image.ts',
      'skills/prwatch/scripts/prwatch.ts',
      '.codex/hooks/**/*.ts',
    ],
    // scripts/ の契約テストは 1 ケースごとに bash / fake CLI の子プロセスを起動する。
    // ホストの負荷次第でこの spawn が数秒遅延するため、vitest 既定の 5s では足りない
    testTimeout: 30_000,
  },
}
