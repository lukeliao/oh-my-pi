---
name: omp-packaging
description: Build, install, and verify the local omp distribution that bundles a custom-version oh-my-pi binary, semble_rs helper, custom tools, and local Model2Vec model.
---

# OMP Packaging & Deployment

Build a host-native omp bundle that ships the 9 `semble_*` custom tools (`semble_digest`, `semble_search`, `semble_deps`, `semble_impact`, `semble_tree`, `semble_find_related`, `semble_find_pattern`, `semble_encode`, `semble_savings`), the `semble_rs` Rust helper binary, and a local Model2Vec model as a self-contained distribution for all x64 workstations. (`semble_plan` was removed in 98b49860e3 — benchmark audit showed poor standalone hit-rate vs `semble_search`.)

## On a machine with the source repo (`agents_harness/oh-my-pi`)

1. Confirm cwd is `agents_harness/oh-my-pi`.
2. Confirm model exists at `${SEMBLE_MODEL_PATH:-$HOME/.cache/semble/models/potion-code-16M-v2}` and contains `config.json`, `model.safetensors`, `modules.json`, `tokenizer.json`. (v2 = potion-code-16M-v2, float16; verified 2026-08-04: R@1 72→75%, R@5 90→97%, R@10 95→100%, MRR 0.7871→0.8434 on eval_set_100.)
3. Build the bundle:
   ```bash
   bun scripts/build-semble-omp-package.ts --model-path "$SEMBLE_MODEL_PATH"
   ```
   Step 3 builds natives via `bazel-natives host` (`pi_natives.linux-x64.node`). Since 19.4
   linux-x64 ships a **single** addon — the old `-baseline`/`-modern` variants and the
   `ensureBaselineNative()` step are gone. The addon must carry
   `PI_NATIVES_VERSION_STAMP:<ver>`; rebuild with
   `bun scripts/bazel-natives.ts linux-x64 --dest packages/natives/native` (~7 min cold) after a
   version bump. Before/after any build, check that `packages/utils/package.json` is
   unmodified — a failed step 4 leaves it rewritten with the custom version.
4. The bundle lands in `~/.local/share/omp-bundles/omp-*-linux-x64/` (default; override with `--out-dir`). `<bundle>/VERSION` holds the version — three machines keep their own `~/.local/share/omp-bundles/` after deploy.
5. On the target machine, run `./install.sh --force`.

## On a target machine with only the pre-built bundle

1. Extract/copy the bundle directory to any location.
2. Install:
   ```bash
   ./install.sh --prefix ~/.local/bin --agent-dir ~/.omp/agent --force
   # Or defaults: prefix=~/.local/bin, agent-dir=~/.omp/agent
   ```
3. Verify:
   ```bash
   omp --version   # must include -custom. timestamp
   ```

## What the installer deploys

| Path | Purpose |
|---|---|
| `$PREFIX/omp` | Symlink to bundle's `bin/omp` wrapper |
| `$AGENT_DIR/tools/semble-rs/index.ts` | 9 custom tools |
| `$AGENT_DIR/skills/<name>/SKILL.md` | All repo-level skills from `.omp/skills/` (omp-packaging, omp-upstream-merge, ...) installed user-level, available from any cwd |
| `$AGENT_DIR/config.yml` | `tools.commands: true`（19.1.0 起的键名，默认开；discoverable 的自定义工具在 bash 里以裸命令 `<tool> args` / `<tool> --help` 调用，`loadMode: "essential"` 的 `semble_search`/`semble_deps` 仍是一等工具）
| `~/.omp/cache/fastembed-runtime/<version-key>/` | Pre-seeded mnemopi embedding runtime (fastembed + onnxruntime-node); copied for each missing version-key, avoids first-use network install that can stall the agent |
| `~/.omp/cache/fastembed/<model>/` | Pre-seeded mnemopi embedding model weights (`model_optimized.onnx` + config/tokenizer sidecars); avoids first-use HuggingFace download that can stall the agent |

The `omp` wrapper automatically sets `PI_CODING_AGENT_DIR` to `$AGENT_DIR` and resolves `SEMBLE_RS_BIN` / `SEMBLE_MODEL_PATH` to bundle-local paths. It also exports `HTTP_PROXY`/`HTTPS_PROXY` → `http://100.106.79.92:7897`（NUC mihomo 的 Tailscale IP——**用 IP 不用主机名**：desktop WSL2 的 /etc/hosts 无 MagicDNS 条目，主机名解析不了，2026-10-22 实测）with `NO_PROXY` covering `localhost,127.0.0.1,::1,.ts.net` + RFC1918——read 工具的本地 fetch 因此可过 NUC mihomo 访问被墙站点（2026-10-22 四机实测 read 链路继承该 env；browser/Chromium 是否继承未验证，不作承诺）。

## Fleet deploy (`scripts/omp-deploy.sh`)

`./scripts/omp-deploy.sh <bundle-dir>` installs locally, rsyncs the bundle to
cnp6s / ser9 / desktop / server1, runs `install.sh --force` there, then verifies versions.

- **The version check resolves what the user actually runs.** It asks a login shell
  for `command -v omp`, follows the symlink with `readlink -f`, and requires the
  result to be `omp-bundles/<this bundle>/bin/omp`. A stale npm/bun-global `omp`
  earlier on PATH fails the deploy with `SHADOWED on <host>` instead of silently
  reporting parity (2026-11-04: desktop ran a five-month-old 16.0.1 from
  `~/.bun/bin` while `~/.local/bin/omp` pointed at the new bundle).
- **Old bundles are pruned after the check.** Each bundle is ~1.3G and they had
  grown to 128 / 130G across the fleet. The deploy keeps the deployed bundle plus
  any bundle a live process still maps (`pgrep -f "omp-bundles/<n>/lib/omp"`) and
  deletes the rest; `OMP_DEPLOY_PRUNE=0` opts out.
- `OMP_DEPLOY_REMOTES="hostA hostB"` deploys a subset (e.g. a machine is offline) —
  call out the skipped host in the report and deploy it once it is back. An **empty**
  value falls back to the default five-host list (2026-11-23: passing `""` re-ran a
  full deploy and died on the offline host, re-arming control markers on cnp6s).
- **L1 experiment grouping must be restored after every deploy.** `install.sh` copies
  `tools/semble-rs/index.ts` verbatim, markers included, so all machines come back as
  treatment. For control machines use
  `OMP_DEPLOY_CONTROL_HOSTS="cnp6s ser9 desktop server1" ./scripts/omp-deploy.sh <bundle>`
  (runs `scripts/semble-l1-control.sh` after the version check, idempotent: re-run
  reports `stripped=0`). Verify: treatment `local` = 2 marker lines, controls = 0.
  Since 19.1.0 the control arm is a bash tool command (`semble_search …`) rather than
  an `xd://` device — record that semantic change with any adoption comparison.

## Do not do

- Do not run `scripts/release.ts` (commits, tags, pushes — that is the official release path).
- Do not rely on cwd-relative `../semble_rs` on target machines (the wrapper sets absolute `SEMBLE_RS_BIN`).

## Windows MSI distribution (since 2026-08-29)

Build a per-user Windows installer (`.msi`, no admin) containing the fork
exe, `semble_rs.exe`, the model, tool commands, and bundled skills:

```bash
# 1. Cross-compile the exe (needs pi_natives.win32-x64.node — see below)
CROSS_TARGET=windows-x64 bun --cwd=packages/coding-agent run build
# 2. Build the MSI (stages tools/skills/model from a linux bundle, cross-builds semble_rs.exe)
bash scripts/ci-build-msi.sh 18.0.10 \
  packages/coding-agent/dist/omp-windows-x64.exe \
  ~/.local/share/omp-bundles/omp-<ver>-linux-x64 \
  /tmp/omp-windows-x64.msi
```

- Requires `wixl >= 0.105` (Environment support): `micromamba create -y -p ~/.local/msitools-env -c conda-forge 'msitools=0.106'`; script auto-prefers that prefix. Also: `gcc-mingw-w64-x86-64` + `rustup target add x86_64-pc-windows-gnu` (stable; the repo's rust-toolchain.toml would otherwise poison the cross build).
- The win32 pi_natives addon is cross-built from Linux via bazel: `bun scripts/bazel-natives.ts win32-x64`. Bazel downloads the LLVM/MSVC toolchain — set `HTTPS_PROXY` if GitHub release assets stall, and keep `~/.bazelrc` `startup --output_user_root` on a roomy disk.
- The exe component uses REGISTRY keypaths (not file keypaths): unversioned-file costing skips identical existing exes and the upgrade uninstall then deletes them, leaving no exe. Do not switch back to file keypaths.
- Model is pinned in-repo via git-lfs (`resources/models/potion-code-16M-v2`); CI checks out with `lfs: true` and asserts the safetensors is not an LFS pointer.
- Validated live 2026-08-29 on real Windows (desktop WSL2 host): install / upgrade 18.0.10→18.0.11 (single product, exe recopied) / uninstall (files, env vars, PATH fragment all removed).
