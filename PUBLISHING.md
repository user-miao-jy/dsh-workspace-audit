# Publishing checklist

Use this as the human-facing plan when the repository goes public.

## 1. Final review

- [ ] Read `index.js` and `lib/audit.js`; confirm the plugin only reads:
      `fs.readFileSync`, `fs.readdirSync`, `fs.statSync`, `fs.openSync` — no writes.
- [ ] Run `node --check index.js` and `node --check lib/audit.js`.
- [ ] Run the plugin once in a fresh session (`/unused`) and confirm the report.
- [ ] Fill in the review line in `AI-GENERATED.md` with your name.

## 2. Create the repository

Web route (no Git installed):

1. <https://github.com/new> → name `dsh-workspace-audit`, public, no template.
2. **Add file → Upload files**, drag every file and folder from this directory.
3. Commit message:

   ```text
   feat: workspace file audit plugin

   AI-Generated: yes
   Generated-By: DeepSeek Harness (deepseek-flash) on 2026-12-14
   Reviewed-By: <your name>
   ```

CLI route (Git + GitHub CLI):

```bash
winget install --id Git.Git -e
winget install --id GitHub.cli -e
gh auth login

cd .dsh-plugins/workspace-audit
git init
git add .
git commit -m "feat: workspace file audit plugin" -m "AI-Generated: yes" -m "Generated-By: DeepSeek Harness (deepseek-flash) on 2026-12-14" -m "Reviewed-By: <your name>"
gh repo create dsh-workspace-audit --public --source=. --remote=origin --push
```

## 3. Mark it as AI-generated

GitHub has no repository-level AI badge (2026-12), so use all four signals:

- [ ] README banner (already in place)
- [ ] `AI-GENERATED.md` (already in place)
- [ ] topics: `gh repo edit --add-topic ai-generated,dsh-plugin,deepseek-harness`
- [ ] commit trailer (shown above)

Optional rendered badge: <https://ai-level.dev>, Quillx, or
`vibe-coded-badge-action` in CI.

## 4. Release

```bash
pnpm pack --pack-destination dist
gh release create v0.2.0 dist/dsh-workspace-audit.tgz \
  --title "v0.2.0" \
  --notes "First public release. AI-generated, human-reviewed."
```

The release asset makes `dsh plugin add <release-url>` work.

