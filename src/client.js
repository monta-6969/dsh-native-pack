/**
 * Merged browser half of the native capability pack.
 *
 * One package may publish exactly one client bundle, and the module loader
 * registers it under the package name; this file therefore contains the three
 * UI features side by side, each as its own install function with its own
 * private scope. The host rows are split by package subpath, but the browser
 * artifact is one artifact.
 *
 * Loader contract: executing this file only registers a factory. Every side
 * effect (styles, locale dictionaries, slot registrations) runs when the
 * factory is materialized, and each feature's `apply` is called on the merged
 * plugin's context.
 */
window.__ModuleLoader__.load({
  id: 'dsh-native-pack',
  factory(require) {
    // ── 会话导出目录：菜单行、剪贴板、toast（原 dsh-session-path-export）
    function installExporterUi(require) {
  
      const { jsx } = require('react/jsx-runtime');
      // 0.2.3 起 ui-primitives 变成 `immediately` 动态插件包：包根在 Node 里只剩空的
      // Host 入口，实体导出全在 `./client` 子路径（浏览器里两个说明符指向同一行，
      // 但官方代码一律只写 `/client`，这里跟上）。
      const ui = require('@deepseek-ai/dsh-client-ui-primitives/client');
      const { createSnapshotStore } = require('@deepseek-ai/dsh-client-store');
  
      /** Locale namespace owned by this bundle. */
      const NS = 'session-path-export';
  
      /** Document-relative routes this bundle reuses. */
      const MARKDOWN_ROUTE = 'api/session.markdown';
      /** Route registered by the Host half. */
      const FILE_ROUTE = 'api/session.export-file';
  
      /** Icon key this bundle registers into the shared context-menu icon slot. */
      const ICON_KEY = 'session-path-export.folder';
  
      /** Contribution id of this bundle's Session header row. */
      const CONTRIBUTION_ID = 'session-path-export.export';
  
      /** Header order: after the shipped download row (100), before feedback (600). */
      const HEADER_ORDER = 300;
  
      /** Sidebar row order: after the shipped “copy Session ID” row (450), before “open in app” (500). */
      const SIDEBAR_ORDER = 470;
  
      const zh = {
        'menu.exportPath': '导出为目录并复制路径',
        'toast.pathCopied': '已导出并复制目录路径',
        'toast.pathCopiedWithMedia': '已导出（含图片）并复制目录路径',
        'toast.pathNotCopied': '已导出到该路径，但复制未成功，请手动复制',
        'toast.mediaPartialCopied': '已导出并复制目录路径，但有 {count} 张图片未能读取（正文保留标签）',
        'toast.mediaPartial': '已导出到该路径，但有 {count} 张图片未能读取，请手动复制路径',
        'toast.exportFailed': '导出失败，请重试',
      };
  
      const en = {
        'menu.exportPath': 'Export folder and copy path',
        'toast.pathCopied': 'Exported, folder path copied',
        'toast.pathCopiedWithMedia': 'Exported with images, folder path copied',
        'toast.pathNotCopied': 'Exported to this path, but the copy failed — copy it manually',
        'toast.mediaPartialCopied': 'Exported and copied the folder path, but {count} image(s) could not be read; the transcript keeps their labels',
        'toast.mediaPartial': 'Exported to this path, but {count} image(s) could not be read — copy the path manually',
        'toast.exportFailed': 'Export failed. Try again.',
      };
  
      /** Readable message from an unknown rejection. */
      function messageOf(error) {
        return error instanceof Error ? error.message : String(error);
      }
  
      /** Clipboard write: the shell helper first, then the selection-based fallback. */
      async function copyText(text) {
        if (typeof ui.writeClipboard === 'function') {
          try {
            if (await ui.writeClipboard(text)) return true;
          } catch {
            /* fall through to the selection-based path */
          }
        }
        try {
          const area = document.createElement('textarea');
          area.value = text;
          area.setAttribute('readonly', '');
          area.style.position = 'fixed';
          area.style.top = '-1000px';
          area.style.opacity = '0';
          document.body.appendChild(area);
          area.select();
          const copied = typeof document.execCommand === 'function' && document.execCommand('copy');
          area.remove();
          return copied === true;
        } catch {
          return false;
        }
      }
  
      /**
       * Reserve the clipboard slot while the click still counts as user
       * activation: a ClipboardItem accepts a promise, so the text can arrive
       * seconds later when the export finishes.
       * @returns null when this browser cannot defer the write.
       */
      function beginDeferredWrite(preparation) {
        const clipboard = navigator.clipboard;
        if (typeof globalThis.ClipboardItem !== 'function') return null;
        if (clipboard === undefined || typeof clipboard.write !== 'function') return null;
        const data = preparation.then(
          (result) => new Blob([result.path], { type: 'text/plain' }),
        );
        try {
          return {
            promise: clipboard.write([new globalThis.ClipboardItem({ 'text/plain': data })]),
          };
        } catch {
          return null;
        }
      }
  
      /** Root-overlay toast for this bundle's settled outcomes. */
      function SessionExportToast(props) {
        const { useNotice, dismiss } = props;
        const notice = useNotice((state) => state.notice);
        if (notice === null) return null;
        const text = notice.detail === '' ? notice.text : `${notice.text} ${notice.detail}`;
        if (notice.kind === 'success') {
          return jsx(ui.Toast, { text, tone: 'success', onDone: dismiss, key: notice.seq });
        }
        return jsx(ui.Toast, {
          text,
          icon: jsx(ui.IconWarningOutlineRegular, {}),
          onDone: dismiss,
          key: notice.seq,
        });
      }
  
      return {
        inject: ['slots', 'locale', 'contextMenus'],
        apply(ctx) {
          const exportState = createSnapshotStore({ busy: false, notice: null });
          let noticeSeq = 0;
  
          ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'session-path-export: dictionaries');
          const t = ctx.locale.bind(NS);
  
          /** Publish one settled outcome to the root toast. */
          function notify(kind, text, detail = '') {
            exportState.update((state) => {
              state.notice = { kind, text, detail, seq: ++noticeSeq };
            });
          }
  
          /**
           * Let the Host export the Session. It formats the transcript and
           * collects image references from ONE Session snapshot, so the two can
           * never disagree about which image an occurrence means. A Host that
           * cannot load the shipped formatter answers 501 (an older Host: 400);
           * only then fall back to the legacy browser-transcript contract.
           */
          async function runExport(sessionId) {
            const id = String(sessionId);
            const post = (body) => fetch(FILE_ROUTE, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(body),
            });
            const requirePath = async (response) => {
              const result = await response.json().catch(() => ({}));
              if (!response.ok || typeof result.path !== 'string') {
                throw new Error(typeof result.error === 'string' ? result.error : `HTTP ${response.status}`);
              }
              return result;
            };
            const hostFormatted = await post({ sessionId: id });
            const hostResult = await hostFormatted.json().catch(() => ({}));
            if (hostFormatted.ok && typeof hostResult.path === 'string') return hostResult;
            if (hostFormatted.status !== 501 && hostFormatted.status !== 400) {
              throw new Error(typeof hostResult.error === 'string' ? hostResult.error : `HTTP ${hostFormatted.status}`);
            }
            const markdown = await fetch(
              `${MARKDOWN_ROUTE}?${new URLSearchParams({ sessionId: id })}`,
            );
            if (!markdown.ok) throw new Error(`HTTP ${markdown.status}`);
            const body = await markdown.text();
            return requirePath(await post({ sessionId: id, markdown: body }));
          }
  
          /** Finish one export: copy the folder path and report through the toast. */
          async function settle(preparation, deferred) {
            try {
              const result = await preparation;
              let copied = false;
              if (deferred !== null) {
                try {
                  await deferred.promise;
                  copied = true;
                } catch {
                  copied = await copyText(result.path);
                }
              } else {
                copied = await copyText(result.path);
              }
              const withMedia = typeof result.media === 'number' && result.media > 0;
              const mediaFailures = typeof result.mediaFailures === 'number' ? result.mediaFailures : 0;
              if (mediaFailures > 0) {
                // The export still succeeded; say so, but do not hide the fact
                // that some labels stayed text (the Host reports the count).
                notify(
                  'warning',
                  t(copied ? 'toast.mediaPartialCopied' : 'toast.mediaPartial', { count: mediaFailures }),
                  result.path,
                );
              } else if (!copied) notify('success', t('toast.pathNotCopied'), result.path);
              else {
                notify('success', t(withMedia ? 'toast.pathCopiedWithMedia' : 'toast.pathCopied'), result.path);
              }
            } catch (error) {
              notify('failed', t('toast.exportFailed'), messageOf(error));
            } finally {
              exportState.update((state) => {
                state.busy = false;
              });
            }
          }
  
          /** Export one Session to `<outDir>/<sessionId>/` and copy that path. */
          function exportPath(sessionId) {
            if (exportState.getSnapshot().busy) return;
            exportState.update((state) => {
              state.busy = true;
            });
            const preparation = runExport(sessionId);
            const deferred = beginDeferredWrite(preparation);
            void settle(preparation, deferred);
          }
  
          ctx.slots.inject('contextMenu.icon', () =>
            ctx.slots.register({ name: 'contextMenu.icon', key: ICON_KEY }, ui.IconFolderOpenRegular),
          );
  
          /**
           * One contribution per Session menu target family.
           *
           * `sessionHeader` is the conversation header's “…” trigger; `session` is
           * the sidebar Session row's trigger, where the row sits right after the
           * shipped “copy Session ID” row and before “open in app”.
           */
          const CONTRIBUTION_ID = 'session-path-export.export';
  
          const MENUS = [
            { target: 'sessionHeader', order: HEADER_ORDER },
            { target: 'session', order: SIDEBAR_ORDER },
          ];
  
          for (const menu of MENUS) {
            ctx.effect(
              () =>
                ctx.contextMenus.register({
                  id: `${CONTRIBUTION_ID}.${menu.target}`,
                  target: menu.target,
                  order: menu.order,
                  observe: () => [exportState, ctx.locale],
                  resolve: ({ sessionId }) => [
                    {
                      id: 'exportPath',
                      label: t('menu.exportPath'),
                      icon: { key: ICON_KEY },
                      disabled: exportState.getSnapshot().busy,
                      run: () => {
                        exportPath(sessionId);
                      },
                    },
                  ],
                }),
              `session-path-export: ${menu.target} row`,
            );
          }
  
          ctx.slots.inject('shell.overlay', () =>
            ctx.slots.register(
              {
                name: 'shell.overlay',
                id: 'session-path-export.toast',
                locale: NS,
                inject: () => ({
                  hooks: { notice: exportState },
                  dismiss: () => {
                    exportState.update((state) => {
                      state.notice = null;
                    });
                  },
                }),
              },
              SessionExportToast,
            ),
          );
        },
      };
      }

    // ── 转换对话模式：菜单子项与导航（原 dsh-session-preset-transfer）
    function installTransferUi(require) {
  
      const ui = require('@deepseek-ai/dsh-client-ui-primitives/client');
  
      /** Locale namespace owned by this bundle. */
      const NS = 'session-preset-transfer';
  
      /** Document-relative route registered by the Host half. */
      const ROUTE = 'api/session.convert-mode';
  
      /** Icon keys this bundle registers into the shared context-menu icon slot. */
      const ICON_CONVERT = 'session-preset-transfer.convert';
      const ICON_MODE = 'session-preset-transfer.preset';
  
      /** How long one roster read is reused before a menu open refreshes it. */
      const ROSTER_TTL_MS = 15000;
  
      const zh = {
        'menu.convert': '转换对话模式',
        'menu.reload': '（当前 · 重新载入）',
        'menu.broken': '（不可用）',
        'menu.empty': '当前没有可切换的模式',
        'menu.rosterFailed': '读取模式列表失败',
        'toast.done': '已在新模式中续接：{mode}',
        'toast.reloaded': '已用最新的「{mode}」配置重新载入',
        'toast.modeUnrecorded': '新会话已打开，但模式记录没写进去（右上角可能仍显示旧模式）：',
      'toast.partial': '（已完成，但有警告：{detail}）',
        'toast.createdOnly': '已创建新会话（{id}），但没能自动切过去，请到列表里打开它',
        'toast.failed': '转换失败：',
      };
  
      const en = {
        'menu.convert': 'Convert conversation mode',
        'menu.reload': '(current · reload)',
        'menu.broken': '(unavailable)',
        'menu.empty': 'No other mode is available',
        'menu.rosterFailed': 'Could not read the mode list',
        'toast.done': 'Continued in mode: {mode}',
        'toast.reloaded': 'Reloaded with the current "{mode}" composition',
        'toast.modeUnrecorded': 'The new Session is open, but its mode record did not land (the header may still show the old mode): ',
      'toast.partial': ' (completed with a warning: {detail})',
        'toast.createdOnly': 'Created the new Session ({id}) but could not open it — open it from the list',
        'toast.failed': 'Conversion failed: ',
      };
  
      /** Readable message from an unknown rejection. */
      function messageOf(error) {
        return error instanceof Error ? error.message : String(error);
      }
  
      return {
        inject: ['slots', 'locale', 'contextMenus', 'sessions', 'uiWorkspace'],
  
        /**
         * Mount the Session menu rows.
         * @param ctx - browser context carrying locale, menus, Sessions, and navigation.
         */
        apply(ctx) {
          ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'session-preset-transfer: dictionaries');
          const t = ctx.locale.bind(NS);
  
          ctx.slots.inject('contextMenu.icon', function* () {
            const icons = {
              [ICON_CONVERT]: ui.IconContextInjectionOutlineRegular,
              [ICON_MODE]: ui.IconAgentPresetOutlineRegular,
            };
            for (const [key, Icon] of Object.entries(icons)) {
              yield ctx.slots.register({ name: 'contextMenu.icon', key }, Icon);
            }
          });
  
          /** Last roster read; `at` of 0 means "never read". */
          let roster = { presets: [], defaultId: null, unavailable: null, error: null, at: 0 };
          let inflight;
          let busy = false;
  
          /**
           * Read the mode roster, reusing a recent read.
           * @param force - read again even when the cached copy is fresh.
           * @returns the roster (possibly the previous one, marked with `error`).
           */
          function loadRoster(force) {
            if (!force && roster.at !== 0 && Date.now() - roster.at < ROSTER_TTL_MS) {
              return Promise.resolve(roster);
            }
            inflight ??= (async () => {
              try {
                const response = await fetch(ROUTE, { headers: { accept: 'application/json' } });
                const body = await response.json().catch(() => ({}));
                if (!response.ok || !Array.isArray(body.presets)) {
                  throw new Error(typeof body.error === 'string' ? body.error : `HTTP ${response.status}`);
                }
                roster = {
                  presets: body.presets,
                  defaultId: typeof body.defaultId === 'string' ? body.defaultId : null,
                  unavailable: typeof body.unavailable === 'string' ? body.unavailable : null,
                  error: null,
                  at: Date.now(),
                };
              } catch (error) {
                // No `at` on failure: the next menu open retries instead of
                // showing a stale explanation for the whole TTL.
                roster = { ...roster, error: messageOf(error), at: 0 };
              } finally {
                inflight = undefined;
              }
              return roster;
            })();
            return inflight;
          }
  
          /**
           * The preset a Session runs, from its list summary.
           * @param sessionId - Session identity.
           * @returns the recorded preset id, or undefined when none is recorded.
           */
          function presetOf(sessionId) {
            const summary = ctx.sessions.list.getSnapshot().byId[sessionId];
            const recorded = summary === undefined ? undefined : summary.projectionValues?.agentPreset;
            return typeof recorded === 'string' ? recorded : undefined;
          }
  
          /**
           * One submenu row per composed mode.
           *
           * The mode a Session already runs is offered too: carrying a
           * conversation into its own mode is how a person applies an edited
           * composition (new prompt sections, new tools, new arguments) to that
           * conversation, which the in-place switch refuses once a turn started.
           * @param sessionId - Session being converted.
           * @returns menu actions; a single disabled row explains an empty roster.
           */
          function modeRows(sessionId) {
            const current = presetOf(sessionId);
            const rows = roster.presets.map((row) => {
              const label = typeof row.name === 'string' && row.name !== '' ? row.name : row.id;
              const isCurrent = row.id === current;
              const broken = typeof row.broken === 'string' && row.broken !== '';
              const suffix = broken ? ` ${t('menu.broken')}` : isCurrent ? ` ${t('menu.reload')}` : '';
              return {
                id: `mode:${row.id}`,
                label: `${label}${suffix}`,
                icon: { key: ICON_MODE },
                disabled: busy || broken,
                run: () => convert(sessionId, row.id, label),
              };
            });
            if (rows.length > 0) return rows;
            return [{
              id: 'mode:none',
              label: roster.error !== null
                ? t('menu.rosterFailed')
                : roster.unavailable ?? t('menu.empty'),
              disabled: true,
            }];
          }
  
          /**
           * Carry one conversation into `presetId` and open the carried Session.
           * @param sessionId - source Session.
           * @param presetId - target mode.
           * @param presetLabel - display name for the confirmation.
           * @returns completion; failures surface as a notice.
           */
          async function convert(sessionId, presetId, presetLabel) {
            if (busy) return;
            busy = true;
            try {
              const response = await fetch(ROUTE, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ sessionId: String(sessionId), agentPreset: presetId }),
              });
              const body = await response.json().catch(() => ({}));
              if (!response.ok || typeof body.sessionId !== 'string') {
                throw new Error(typeof body.error === 'string' ? body.error : `HTTP ${response.status}`);
              }
              // The carried Session and its naming/mode records are already
              // durable; only the catalogue and navigation follow. Neither may
              // turn a successful carry into a reported failure.
              try {
                await ctx.sessions.refresh();
              } catch {
                /* a stale catalogue costs a sidebar refresh, not the Session */
              }
              try {
                ctx.uiWorkspace.openSession(body.sessionId);
              } catch {
                ctx.contextMenus.notify(t('toast.createdOnly').replace('{id}', body.sessionId), false);
                return;
              }
              // Same mode means the Host re-applied that composition to this
              // conversation; say so instead of claiming a mode change.
              const done = body.reloaded === true ? t('toast.reloaded') : t('toast.done');
              const text = done.replace('{mode}', presetLabel);
              // The mode record is the one failure that makes the success claim
              // itself wrong. Everything else (child-route authorization, title)
              // is a real partial success and must be shown instead of dropped.
              if (body.modeRecorded === false) {
                const reason = typeof body.warning === 'string' ? body.warning : '';
                ctx.contextMenus.notify(`${t('toast.modeUnrecorded')}${reason}`, false);
                return;
              }
              const problems = [];
              if (typeof body.warning === 'string' && body.warning !== '') problems.push(body.warning);
              if (typeof body.titleError === 'string' && body.titleError !== '') problems.push(body.titleError);
              if (problems.length > 0) {
                ctx.contextMenus.notify(`${text}${t('toast.partial', { detail: problems.join('; ') })}`, true);
                return;
              }
              ctx.contextMenus.notify(text, true);
            } catch (error) {
              ctx.contextMenus.notify(`${t('toast.failed')}${messageOf(error)}`, false);
            } finally {
              busy = false;
            }
          }
  
          /**
           * One contribution per Session menu family: the conversation header's
           * "…" trigger and the sidebar Session row's "…" trigger.
           */
          const MENUS = [
            { target: 'sessionHeader', order: 320 },
            { target: 'session', order: 460 },
          ];
  
          for (const menu of MENUS) {
            ctx.effect(() => ctx.contextMenus.register({
              id: `session-preset-transfer.convert.${menu.target}`,
              target: menu.target,
              order: menu.order,
              observe: () => [ctx.locale, ctx.sessions.list],
              resolve: async ({ sessionId }) => {
                await loadRoster(false);
                return [{
                  id: 'convert',
                  label: t('menu.convert'),
                  icon: { key: ICON_CONVERT },
                  disabled: busy,
                  children: modeRows(sessionId),
                }];
              },
            }), `session-preset-transfer: ${menu.target} row`);
          }
        },
      };
      }

    // ── 压缩圆环与面板、发送方式开关（原 dsh-compact-panel）
    function installCompactUi(require) {
  
      const React = require('react')
      const h = React.createElement
  
      // 这个包的客户端半边：自带「上下文已用」圆环与弹窗（阈值滑条 + 立即压缩 + 压缩次数）。
      // 下面这面旗子会被 dsh-coding-next-preset 的客户端读到——老版本那份还留着同样的
      // 面板做兜底，看到旗子就不再渲染，所以两边同时装箱也只会有一个圆环。
      globalThis.__dshCompactPanelClient = true
  
      /** Locale namespace owned by this plugin. */
      const NS = 'settings.compactPanel'
      /** Same-origin routes mounted by this bundle's Host half. */
      const ROUTES = '/api/coding-next'
  
      const zh = {
        usageLine: '上下文已用',
        ctxUsed: '上下文已用',
        ctxSystem: '系统提示词',
        ctxTools: '工具定义',
        ctxMessages: '对话消息',
        thresholdLabel: '自动压缩阈值',
        thresholdHint: '占用到 {percent}%（约 {tokens} tokens）时，在轮末空闲时自动压缩；goal 继续时会在下一轮开始前先压缩。',
        thresholdHintNoTokens: '占用到 {percent}% 时，在轮末空闲时自动压缩；goal 继续时会在下一轮开始前先压缩。',
        compactNow: '立即压缩',
        biliOwned: '压缩由 bili 接管：入口是 compress 工具，官方 /compact 已停用。',
        biliMissing: 'bili 已接管但代理不可达：compress 还没注册，当前没有可用的压缩入口。',
        compacting: '压缩中…',
        compactDone: '已压缩。',
        busyHint: '会话正在运行，空闲后才能压缩。',
        savedThreshold: '阈值已保存。',
        resetThresholdDone: '已回到默认阈值。',
        presetScoped: '只对「{preset}」这个预设生效',
        presetUsingDefault: '这个预设还没单独设过，当前用默认 {percent}%。',
        presetNoPreset: '当前会话没有预设，阈值单独保存。',
        sessionUnknown: '这个会话还没准备好（加载或切换中），阈值暂时不能改。',
        resetToDefault: '回到默认 {percent}%',
        compactionLabel: '累计压缩',
        compactionValue: '已压缩 {total} 次',
        compactionNone: '还没有压缩过',
        compactionHint: '含手动 /compact 与自动压缩',
        modeTitle: '发送方式',
        modeInterject: '插话',
        modeQueue: '排队',
        modeInterjectHint: '运行中直接插话：立刻进入当前这一轮',
        modeQueueHint: '运行中先排队：本轮结束后再发送（/compact 同样等空闲时执行）',
        modeSaved: '发送方式已改为「{name}」。',
        compactQueueStrip: '压缩命令已排队：这一轮结束后自动执行',
        compactQueueCancel: '取消排队',
        compactCancelled: '已取消排队的压缩。',
        failed: '操作失败：'
      }
  
      const en = {
        usageLine: 'Context used',
        ctxUsed: 'Context used',
        ctxSystem: 'System prompt',
        ctxTools: 'Tool definitions',
        ctxMessages: 'Conversation',
        thresholdLabel: 'Auto-compact threshold',
        thresholdHint: 'Compacts at the next idle point after a turn once usage reaches {percent}% (about {tokens} tokens); with a running goal it compacts before the next round starts.',
        thresholdHintNoTokens: 'Compacts at the next idle point after a turn once usage reaches {percent}%; with a running goal it compacts before the next round starts.',
        compactNow: 'Compact now',
        biliOwned: 'Compression is owned by bili: the entry point is the compress tool, /compact is off.',
        biliMissing: 'bili owns compression but its proxy is unreachable: compress is not registered, so there is no compaction entry right now.',
        compacting: 'Compacting…',
        compactDone: 'Compacted.',
        busyHint: 'The session is running; compact once it is idle.',
        savedThreshold: 'Threshold saved.',
        resetThresholdDone: 'Back to the default threshold.',
        presetScoped: 'Applies to the "{preset}" preset only.',
        presetUsingDefault: 'This preset has no value of its own yet: it uses the default {percent}%.',
        presetNoPreset: 'This session has no preset, so the threshold is saved on its own.',
        sessionUnknown: 'This session is still loading, so the threshold cannot be changed yet.',
        resetToDefault: 'Back to the default {percent}%',
        compactionLabel: 'Compactions',
        compactionValue: 'Compacted {total}×',
        compactionNone: 'No compaction yet',
        compactionHint: 'Includes manual /compact and automatic compaction',
        modeTitle: 'Send mode',
        modeInterject: 'Interject',
        modeQueue: 'Queue',
        modeInterjectHint: 'While running, interject into the current turn immediately',
        modeQueueHint: 'While running, queue it until this turn ends (/compact waits for idle too)',
        modeSaved: 'Send mode switched to {name}.',
        compactQueueStrip: 'Compaction queued: it runs automatically after this turn',
        compactQueueCancel: 'Cancel',
        compactCancelled: 'Queued compaction cancelled.',
        failed: 'Failed: '
      }
  
      const DOCK_CSS = `
  /* 顶掉官方那个「上下文已用」圆环：官方是闭源组件、槽位里没有可插东西的位置，只好由我们
     自己画一个同款（下面的 dcc-*，多出滑条与压缩次数）并在同一行把它藏起来。
     两条规则双保险：
     1) 已知版本的哈希类名（立即生效、零闪烁）；
     2) 结构规则：dock 直接子级里的 span、带 dialog 按钮、按钮里有两个相邻圆环（官方圆环的特征），
        且不是统计药丸。不写 DOM、不认第三方控件；两条都对不上就并排两个圆环，可修可见，不会空白。
     只在**我们已经渲染出数据**（.dcc-live）时才隐藏，绝不连我们自己一起藏掉。 */
  [data-composer-dock]:has(.dcc-live) .A6Bq1a_root{display:none!important}
  [data-composer-dock]:has(.dcc-live) > span:not([data-composer-stat]):has(> button[aria-haspopup="dialog"] svg circle + circle){display:none!important}
  .dcc-root{flex:none;display:inline-flex}
  .dcc-trigger{border-radius:var(--dsw-radius-sm);color:var(--dsw-alias-label-tertiary);font-family:inherit;font-size:var(--dsh-content-font-size-secondary,13px);font-variant-numeric:tabular-nums;line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px));white-space:nowrap;cursor:pointer;background:0 0;border:none;flex:none;align-items:center;gap:6px;padding:1px 8px;display:inline-flex}
  .dcc-trigger[aria-expanded=true]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}
  @media (hover:hover){.dcc-trigger:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}}
  .dcc-track{fill:none;stroke:var(--dsw-alias-border-l3);stroke-width:2px}
  .dcc-fill{fill:none;stroke:var(--dsw-alias-label-tertiary);stroke-width:2px;stroke-linecap:round}
  .dcc-panel{z-index:1100;box-sizing:border-box;border-radius:var(--dsw-radius-lg);background:var(--dsw-specific-menu);width:min(300px,100vw - 24px);backdrop-filter:var(--dsw-menu-backdrop-filter);--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);box-shadow:var(--dsw-elevation-prominent);color:var(--dsw-alias-label-secondary);cursor:default;border:0;padding:12px;font-size:12px;line-height:20px;position:fixed;max-height:calc(100dvh - 24px);overflow-x:hidden;overflow-y:auto;--dsh-scrollbar-thumb:var(--dsw-alias-scrollbar-bg-l2);--dsh-scrollbar-thumb-hover:var(--dsw-alias-scrollbar-hover-l2);outline:none}
  .dcc-header{align-items:center;gap:6px;display:flex}
  .dcc-figures{font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary);margin-left:auto;font-weight:500}
  .dcc-percent{color:var(--dsw-alias-label-primary);font-weight:500}
  .dcc-headline{color:var(--dsw-alias-label-tertiary)}
  .dcc-bar{corner-shape:round;background:var(--dsw-alias-interactive-bg-hover);border-radius:999px;gap:1px;height:4px;margin:10px 0 12px;display:flex;overflow:hidden}
  .dcc-segment{background:var(--meter-tint,var(--dsw-alias-label-tertiary));border-radius:1px;flex:none;min-width:2px;height:100%}
  .dcc-swatch{background:var(--meter-tint);vertical-align:baseline;border-radius:2px;width:8px;height:8px;margin-right:6px;display:inline-block}
  .dcc-tintSystem{--meter-tint:var(--dsw-alias-chart-system)}
  .dcc-tintTools{--meter-tint:var(--dsw-alias-chart-tools)}
  .dcc-tintMessages{--meter-tint:var(--dsw-alias-chart-messages)}
  .dcc-rows{margin:6px 0 0}
  .dcc-row{justify-content:space-between;align-items:center;gap:12px;padding:2px 0;display:flex}
  .dcc-row dt{color:var(--dsw-alias-label-secondary)}
  .dcc-row dd{font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary);margin:0}
  .dcc-sep{border-top:1px solid var(--dsw-alias-border-l1);margin:10px -12px 10px}
  .dcc-slider{box-sizing:border-box;width:100%;margin:6px 0 2px;accent-color:var(--dsw-alias-brand-primary);cursor:pointer}
  .dcc-hint{margin:2px 0 10px;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}
  .dcc-preset{margin-top:-6px}
  .dcc-link{appearance:none;border:none;background:0 0;padding:0;margin-left:2px;font:inherit;color:var(--dsw-alias-brand-primary);cursor:pointer;text-decoration:underline}
  .dcc-link:hover{opacity:.8}
  .dcc-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
  .dcc-btn{appearance:none;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);border-radius:var(--dsw-radius-md);padding:4px 12px;font-family:inherit;font-size:12px;line-height:18px;cursor:pointer}
  .dcc-btn:disabled{cursor:default;opacity:.55}
  .dcc-btn-primary{border-color:transparent;background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-label-primary-inverted);font-weight:500}
  .dcc-btn-primary:hover:not(:disabled){opacity:.88}
  .dcc-note{font-size:12px;line-height:18px;overflow-wrap:anywhere}
  .dcc-note-ok{color:var(--dsw-alias-state-success-primary)}
  .dcc-note-error{color:var(--dsw-alias-state-error-primary)}
  `
  
      /* 发送方式：发送按钮下面那枚小开关 + 悬停展开的两档选择器。
         位置由脚本量出来（fixed + portal），这里只管长相与动效：
         平时是一枚安静的小药丸；悬停发送 200ms 后，右侧先亮起一条细蓝条，
         再一分为二、朝右张开成人字形（上面插话、下面排队）。 */
      const MODE_CSS = `
  .dcc-mode-root{position:fixed;z-index:1000;display:inline-flex;flex-direction:column;align-items:flex-end;pointer-events:auto}
  .dcc-mode-flash{position:absolute;right:0;bottom:calc(100% + 6px);max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:3px 8px;border-radius:var(--dsw-radius-sm);background:var(--dsw-specific-menu);color:var(--dsw-alias-label-secondary);box-shadow:var(--dsw-elevation-prominent);font-family:inherit;font-size:12px;line-height:18px;pointer-events:none}
  .dcc-mode-pill{appearance:none;display:inline-flex;align-items:center;gap:5px;height:20px;padding:0 8px 0 7px;border:0;border-radius:999px;background:0 0;color:var(--dsw-alias-label-tertiary);font-family:inherit;font-size:12px;line-height:20px;cursor:pointer;white-space:nowrap;transition:background-color .16s ease,color .16s ease}
  @media (hover:hover){.dcc-mode-pill:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}}
  .dcc-mode-pill:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}
  .dcc-mode-dot{flex:none;width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-label-caption);transition:background-color .2s ease,box-shadow .2s ease}
  .dcc-mode-pill[data-mode=steer] .dcc-mode-dot{background:var(--dsw-alias-button-info-fill);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-button-info-fill) 18%,transparent)}
  .dcc-mode-pill[data-mode=queue] .dcc-mode-dot{background:var(--dsw-alias-label-tertiary);box-shadow:none}
  .dcc-mode-panel{position:fixed;z-index:1101;display:flex;flex-direction:column;gap:6px;pointer-events:auto}
  .dcc-mode-seg{appearance:none;position:relative;box-sizing:border-box;display:flex;align-items:center;gap:6px;width:100%;height:28px;padding:0 10px;border:0;border-radius:9px;background:color-mix(in srgb,var(--dsw-alias-button-info-fill) 12%,var(--dsw-alias-bg-layer-2));color:var(--dsw-alias-button-info-fill);font-family:inherit;font-size:12px;font-weight:500;line-height:1;cursor:pointer;white-space:nowrap;opacity:0;transform:translate(-4px,var(--dcc-seg-shift,0px)) scaleX(.05);transform-origin:left center;box-shadow:0 0 0 1px color-mix(in srgb,var(--dsw-alias-button-info-fill) 22%,transparent);transition:transform .34s cubic-bezier(.2,.9,.25,1),opacity .12s ease,background-color .16s ease,color .16s ease,box-shadow .2s ease}
  .dcc-mode-seg:first-child{--dcc-seg-shift:17px}
  .dcc-mode-seg:last-child{--dcc-seg-shift:-17px}
  .dcc-mode-panel[data-open=true] .dcc-mode-seg{opacity:1;transform:translate(0,0) scaleX(1)}
  .dcc-mode-panel[data-open=true] .dcc-mode-seg:first-child{transform:translate(0,-2px) rotate(-9deg) scaleX(1)}
  .dcc-mode-panel[data-open=true] .dcc-mode-seg:last-child{transform:translate(0,2px) rotate(9deg) scaleX(1)}
  .dcc-mode-seg.dcc-mode-on{background:var(--dsw-alias-button-info-fill);color:var(--dsw-alias-label-on-color);box-shadow:0 8px 20px -8px color-mix(in srgb,var(--dsw-alias-button-info-fill) 70%,transparent)}
  @media (hover:hover){.dcc-mode-seg:hover:not(.dcc-mode-on){background:color-mix(in srgb,var(--dsw-alias-button-info-fill) 22%,var(--dsw-alias-bg-layer-2))}}
  .dcc-mode-seg:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px}
  @media (prefers-reduced-motion:reduce){.dcc-mode-seg{transition-duration:.01s}}
  .dcc-queue{box-sizing:border-box;display:flex;align-items:center;gap:8px;width:100%;max-width:var(--dsh-composer-card-max-width);margin:0 auto 6px;padding:3px 10px;border-radius:var(--dsw-radius-md);background:color-mix(in srgb,var(--dsw-alias-button-info-fill) 10%,transparent);color:var(--dsw-alias-label-secondary);font-family:inherit;font-size:12px;line-height:18px}
  .dcc-queue-dot{flex:none;width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-button-info-fill);animation:dcc-queue-pulse 1.6s ease-in-out infinite}
  @keyframes dcc-queue-pulse{0%,100%{opacity:1}50%{opacity:.35}}
  .dcc-queue-text{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .dcc-queue-cancel{margin-left:auto;appearance:none;border:none;background:0 0;padding:0;font:inherit;color:var(--dsw-alias-button-info-fill);cursor:pointer;text-decoration:underline;flex:none}
  .dcc-queue-cancel:hover{opacity:.8}
  .dcc-queue-cancel:disabled{opacity:.5;cursor:default}
  `
  
      /**
       * POST one route and normalize the answer.
       * @param route - route name under the prefix.
       * @param body - JSON body.
       * @returns the parsed payload; `{ ok: false, message }` on any failure.
       */
      async function call(route, body) {
        try {
          const response = await fetch(`${ROUTES}/${route}`, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body ?? {})
          })
          const payload = await response.json().catch(() => undefined)
          // `status` is what lets the panel tell "the Host half is not mounted"
          // (404/405 → hide the ring) apart from a transient network/5xx error
          // (keep the ring; the next poll recovers).
          if (payload === undefined || typeof payload !== 'object' || payload === null)
            return { ok: false, message: `HTTP ${response.status}`, status: response.status }
          // 0.3.0 的鉴权门回的是 `{"error":"unauthorized"}`：没有 message 时把 error /
          // HTTP 状态带进提示，别让用户只看到一句空荡荡的「失败」。
          if (typeof payload.message !== 'string' && typeof payload.error === 'string')
            return { ...payload, message: payload.error, status: response.status }
          if (payload.ok === false && typeof payload.message !== 'string')
            return { ...payload, message: `HTTP ${response.status}`, status: response.status }
          return { ...payload, status: response.status }
        } catch (error) {
          return { ok: false, message: error instanceof Error ? error.message : String(error) }
        }
      }
  
      /**
       * Compact token counts the way the shipped meter does.
       * @param value - token count
       * @returns short localized count
       */
      function shortTokens(value) {
        if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
        if (value < 1e3) return String(Math.round(value))
        if (value < 1e6) return `${Math.round(value / 1e2) / 10}K`
        return `${Math.round(value / 1e4) / 100}M`
      }
  
      /** Ring geometry, same as the shipped meter: 14px viewBox, 2px stroke. */
      const RING_RADIUS = 5.5
      const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS
  
      /** `createPortal` when the page exposes react-dom, else render in place. */
      let createPortal = null
      try {
        const reactDom = require('react-dom')
        if (typeof reactDom?.createPortal === 'function') createPortal = reactDom.createPortal
      } catch {
        createPortal = null
      }
  
      /**
       * The shipped context meter, re-drawn with the auto-compact threshold slider, a
       * manual `/compact` button and the session's compaction count inside the same popover.
       *
       * The shipped meter has no slot to extend, so this component replaces its spot in
       * `conversation.composer.dock` visually (the stylesheet hides the original) and
       * reads the Host projections `contextPressure`/`contextBreakdown` plus the
       * Host route that reports the session's compaction count. Without projections
       * it still shows the usage the Host route reports.
       * @param props - `sessionId`, framework `useProjection`, and the bound translator
       */
      function ContextMeterPlus(props) {
        const { sessionId, t } = props
        const useProjection =
          typeof props.useProjection === 'function' ? props.useProjection : () => undefined
        const pressure = useProjection('contextPressure')
        const breakdown = useProjection('contextBreakdown')
  
        const [open, setOpen] = React.useState(false)
        const [position, setPosition] = React.useState(null)
        const [remote, setRemote] = React.useState({
          threshold: 0.35,
          defaultThreshold: 0.35,
          presetName: undefined,
          presetThreshold: undefined,
          // 会话还没就绪（Host 拿不到 agent/session）时为 false：滑条与按钮都先禁用。
          known: true,
          usedTokens: undefined,
          contextWindow: undefined,
          owner: 'dsh',
          compressAvailable: false,
          compactCount: 0,
          lastCompactAt: undefined,
          busy: false
        })
        const [draft, setDraft] = React.useState(null)
        const [busy, setBusy] = React.useState(false)
        const [note, setNote] = React.useState(null)
        // null = 还没问过；false = Host 那半边不在（这个包被关掉了）→ 整个组件不渲染，
        // 官方计量器自然显示出来，不留下一个点了会报错的孤儿按钮。
        const [available, setAvailable] = React.useState(null)
        const rootRef = React.useRef(null)
        const panelRef = React.useRef(null)
        const triggerRef = React.useRef(null)
        const saveTimer = React.useRef(null)
  
        const usedTokens = pressure?.projectedTokens ?? pressure?.pressureTokens ?? remote.usedTokens
        const contextWindow = pressure?.contextWindow ?? remote.contextWindow
        const usagePercent =
          usedTokens === undefined || contextWindow === undefined
            ? undefined
            : Math.min(100, Math.round((usedTokens / contextWindow) * 100))
        // 压缩次数走 Host 路由：那边读的是持久投影（compactPanel.compactions），重挂/重启后仍准确。
        // 不在客户端订阅这个自定义投影 key —— useProjection 只认框架注册过的投影表，
        // 非官方 key 可能直接抛错，把整个计量器一起带下水；路由轮询已经够用。
        const compactCount = remote.compactCount
        const lastCompactAt = remote.lastCompactAt
        const countText = compactCount > 0 ? t('compactionValue', { total: compactCount }) : t('compactionNone')
  
        const refresh = React.useCallback(async () => {
          const payload = await call('compact/state', { sessionId })
          // Only a missing route means "the Host half is not mounted". A network
          // blip, a 5xx or a reload in flight must not permanently delete the
          // meter: `available === false` renders nothing, and before this change
          // one failed first poll left the ring gone until the page reloaded.
          if (payload.ok === true) setAvailable(true)
          else if (payload.status === 404 || payload.status === 405) setAvailable(false)
          if (payload.ok !== true) return
          setRemote({
            threshold: typeof payload.threshold === 'number' ? payload.threshold : 0.35,
            // 阈值按对话预设分开存：Host 那边会告诉面板这一格属于哪个预设、默认值是多少。
            defaultThreshold: typeof payload.defaultThreshold === 'number' ? payload.defaultThreshold : 0.35,
            presetName: typeof payload.presetName === 'string' && payload.presetName !== '' ? payload.presetName : undefined,
            presetThreshold: typeof payload.presetThreshold === 'number' ? payload.presetThreshold : undefined,
            // Host 说会话还没就绪（归档/切换/刚重启）时，别让用户白拖一次再吃报错。
            known: payload.known !== false,
            usedTokens: typeof payload.usedTokens === 'number' ? payload.usedTokens : undefined,
            contextWindow: typeof payload.contextWindow === 'number' ? payload.contextWindow : undefined,
            // bili 生效时压缩归它：面板不再提供 /compact 入口，只报状态。
            owner: payload.owner === 'bili' ? 'bili' : 'dsh',
            compressAvailable: payload.compressAvailable === true,
            compactCount: typeof payload.compactCount === 'number' ? payload.compactCount : 0,
            lastCompactAt: typeof payload.lastCompactAt === 'number' ? payload.lastCompactAt : undefined,
            busy: payload.busy === true
          })
        }, [sessionId])
  
        React.useEffect(() => {
          void refresh()
        }, [refresh])
  
        // 新会话刚建好时 Host 那边还没有占用读数；退一步重试几次，拿不到就一直退回官方计量器。
        React.useEffect(() => {
          let tries = 0
          const timer = setInterval(() => {
            tries += 1
            void refresh()
            if (tries >= 6) clearInterval(timer)
          }, 2000)
          return () => clearInterval(timer)
        }, [refresh])

        // 真正确认「Host 半边不在」（路由 404/405）时组件不渲染，但插件的槽位仍然挂着：
        // 慢速轮询一次，Host 重启/插件重新挂载之后圆环能自己回来，而不是永远消失。
        React.useEffect(() => {
          if (available !== false) return undefined
          const timer = setInterval(() => void refresh(), 15000)
          return () => clearInterval(timer)
        }, [available, refresh])
  
        const placePanel = React.useCallback(() => {
          const element = rootRef.current
          if (element === null || typeof window === 'undefined') return
          const rect = element.getBoundingClientRect()
          const width = Math.min(300, window.innerWidth - 24)
          const right = Math.max(12, Math.min(window.innerWidth - rect.right, window.innerWidth - width - 12))
          setPosition({ right, bottom: Math.max(12, window.innerHeight - rect.top + 8) })
        }, [])
  
        React.useEffect(() => {
          if (!open) return undefined
          void refresh()
          // 每次打开都从干净状态开始：上一次的「已压缩。」或错误提示不应残留。
          setNote(null)
          const timer = setInterval(() => void refresh(), 3000)
          placePanel()
          const onKeyDown = (event) => {
            if (event.key === 'Escape') setOpen(false)
          }
          const onPointerDown = (event) => {
            const root = rootRef.current
            const panel = panelRef.current
            if (root !== null && root.contains(event.target)) return
            if (panel !== null && panel.contains(event.target)) return
            setOpen(false)
          }
          document.addEventListener('keydown', onKeyDown)
          document.addEventListener('pointerdown', onPointerDown, true)
          window.addEventListener('resize', placePanel)
          window.addEventListener('scroll', placePanel, true)
          return () => {
            clearInterval(timer)
            document.removeEventListener('keydown', onKeyDown)
            document.removeEventListener('pointerdown', onPointerDown, true)
            window.removeEventListener('resize', placePanel)
            window.removeEventListener('scroll', placePanel, true)
          }
        }, [open, refresh, placePanel])
  
        // 弹层是 portal 出去的：打开后把焦点移进去，键盘用户才能 Tab 到滑条与按钮；
        // 关闭时如果焦点已经落回页面（面板卸载），就还给触发按钮。
        React.useEffect(() => {
          if (!open || position === null) return undefined
          panelRef.current?.focus?.()
        }, [open, position])
  
        React.useEffect(() => {
          if (!open) return undefined
          return () => {
            if (document.activeElement === null || document.activeElement === document.body) {
              triggerRef.current?.focus?.()
            }
          }
        }, [open])
  
        React.useEffect(
          () => () => {
            if (saveTimer.current !== null) clearTimeout(saveTimer.current)
          },
          []
        )
  
        const thresholdPercent = draft ?? Math.round(remote.threshold * 100)
        const defaultPercent = Math.round(remote.defaultThreshold * 100)
        const thresholdTokens =
          contextWindow === undefined ? undefined : Math.round((thresholdPercent / 100) * contextWindow)
        // bili 接管时官方 /compact 那条命令被它的 gate 关掉了，滑条与按钮都没有意义。
        const biliOwns = remote.owner === 'bili'
        const biliLive = biliOwns && remote.compressAvailable === true
  
        const breakdownTotal =
          breakdown === undefined ? 0 : breakdown.systemTokens + breakdown.toolsTokens + breakdown.messageTokens
        const segments =
          usagePercent === undefined
            ? []
            : (breakdown === undefined || breakdownTotal === 0
                ? [{ key: 'total', tint: undefined, width: usagePercent }]
                : [
                    { key: 'systemTokens', tint: 'dcc-tintSystem', width: (usagePercent * breakdown.systemTokens) / breakdownTotal },
                    { key: 'toolsTokens', tint: 'dcc-tintTools', width: (usagePercent * breakdown.toolsTokens) / breakdownTotal },
                    {
                      key: 'messageTokens',
                      tint: 'dcc-tintMessages',
                      width: (usagePercent * breakdown.messageTokens) / breakdownTotal
                    }
                  ]
              ).filter((segment) => segment.width > 0)
  
        const onSlide = (event) => {
          const next = Number(event.target.value)
          if (!Number.isFinite(next)) return
          setDraft(next)
          setNote(null)
          if (saveTimer.current !== null) clearTimeout(saveTimer.current)
          saveTimer.current = setTimeout(async () => {
            // 带上 sessionId：Host 按这个会话所属的预设存阈值，别的预设不受影响。
            const payload = await call('compact/threshold', { threshold: next / 100, sessionId })
            if (payload.ok === true) {
              setRemote((current) => ({
                ...current,
                threshold: payload.threshold,
                presetThreshold: typeof payload.presetThreshold === 'number' ? payload.presetThreshold : payload.threshold,
                presetName: typeof payload.presetName === 'string' ? payload.presetName : current.presetName,
                defaultThreshold:
                  typeof payload.defaultThreshold === 'number' ? payload.defaultThreshold : current.defaultThreshold
              }))
              setDraft(null)
              setNote({ kind: 'ok', text: t('savedThreshold') })
            } else {
              // 保存失败时滑条必须回到宿主真值：否则滑条停在一个没生效的
              // 数字上，看起来像已经保存成功，下一次刷新又悄悄跳回去。
              setDraft(null)
              setNote({ kind: 'error', text: `${t('failed')}${String(payload.message ?? '')}` })
              void refresh()
            }
          }, 600)
        }
  
        /** 删掉这个预设的单独阈值，回到默认值。 */
        const resetThreshold = async () => {
          setNote(null)
          const payload = await call('compact/threshold', { reset: true, sessionId })
          if (payload.ok === true) {
            setDraft(null)
            setRemote((current) => ({
              ...current,
              threshold: payload.threshold,
              presetThreshold: undefined,
              defaultThreshold:
                typeof payload.defaultThreshold === 'number' ? payload.defaultThreshold : current.defaultThreshold
            }))
            setNote({ kind: 'ok', text: t('resetThresholdDone') })
          } else {
            setNote({ kind: 'error', text: `${t('failed')}${String(payload.message ?? '')}` })
          }
        }
  
        const runNow = async () => {
          // 会话还在跑的时候官方 /compact 必然拒绝（"agent is not idle"），
          // 先把话说清楚，别让用户去撞那句英文报错。
          if (remote.busy) {
            setNote({ kind: 'error', text: t('busyHint') })
            return
          }
          setBusy(true)
          setNote(null)
          try {
            const payload = await call('compact/run', { sessionId })
            if (payload.ok === true) {
              setNote({ kind: 'ok', text: String(payload.text ?? '') || t('compactDone') })
            } else {
              // 竞态：点下去的一瞬间会话又跑起来了。
              const message = String(payload.message ?? '')
              const busyFailure = payload.kind === 'busy' || /not idle|active compaction/i.test(message)
              setNote({
                kind: 'error',
                text: busyFailure ? t('busyHint') : `${t('failed')}${message}`
              })
            }
            await refresh()
          } finally {
            setBusy(false)
          }
        }
  
        if (available === false) return null
        if (usedTokens === undefined) return null
  
        const reading = usagePercent === undefined ? '' : `${usagePercent}%`
        const tooltip = usagePercent === undefined ? t('usageLine') : t('ctxUsed') + ' ' + reading
        const title = compactCount > 0 ? `${tooltip} · ${countText}` : tooltip
  
        const trigger = h(
          'button',
          {
            key: 'trigger',
            ref: triggerRef,
            type: 'button',
            className: 'dcc-trigger dcc-live',
            'aria-label': title,
            'aria-haspopup': 'dialog',
            'aria-expanded': open,
            title,
            onClick: () => setOpen((value) => !value)
          },
          h(
            'svg',
            { viewBox: '0 0 14 14', width: 14, height: 14, 'aria-hidden': true },
            h('circle', { className: 'dcc-track', cx: 7, cy: 7, r: RING_RADIUS }),
            h('circle', {
              className: 'dcc-fill',
              cx: 7,
              cy: 7,
              r: RING_RADIUS,
              strokeDasharray: `${(RING_CIRCUMFERENCE * (usagePercent ?? 0)) / 100} ${RING_CIRCUMFERENCE}`,
              transform: 'rotate(-90 7 7)'
            })
          ),
          h('span', null, reading === '' ? t('usageLine') : reading)
        )
  
        const children = [h('style', { key: 'style' }, DOCK_CSS), h('div', { ref: rootRef, key: 'root' }, trigger)]
  
        if (open) {
          const rows = []
          rows.push(
            h(
              'div',
              { className: 'dcc-header', key: 'header' },
              h('span', { className: 'dcc-headline' }, t('ctxUsed')),
              reading === '' ? null : h('span', { className: 'dcc-percent' }, reading),
              h(
                'span',
                { className: 'dcc-figures' },
                contextWindow === undefined
                  ? `~${shortTokens(usedTokens)}`
                  : `~${shortTokens(usedTokens)} / ${shortTokens(contextWindow)}`
              )
            )
          )
          rows.push(
            h(
              'div',
              { className: 'dcc-bar', key: 'bar' },
              segments.map((segment) =>
                h('div', {
                  key: segment.key,
                  className: segment.tint === undefined ? 'dcc-segment' : `dcc-segment ${segment.tint}`,
                  style: { width: `${segment.width}%` }
                })
              )
            )
          )
          if (breakdown !== undefined) {
            const legend = [
              { key: 'systemTokens', label: 'ctxSystem', tint: 'dcc-tintSystem' },
              { key: 'toolsTokens', label: 'ctxTools', tint: 'dcc-tintTools' },
              { key: 'messageTokens', label: 'ctxMessages', tint: 'dcc-tintMessages' }
            ]
            rows.push(
              h(
                'dl',
                { className: 'dcc-rows', key: 'rows' },
                legend.map((row) =>
                  h(
                    'div',
                    { className: 'dcc-row', key: row.key },
                    h(
                      'dt',
                      null,
                      h('span', { className: `dcc-swatch ${row.tint}`, 'aria-hidden': true }),
                      t(row.label)
                    ),
                    h('dd', null, `~${shortTokens(breakdown[row.key])}`)
                  )
                )
              )
            )
          }
          rows.push(h('div', { className: 'dcc-sep', key: 'sep' }))
          rows.push(
            h(
              'dl',
              { className: 'dcc-rows', key: 'compactions' },
              h(
                'div',
                { className: 'dcc-row' },
                h('dt', null, t('compactionLabel')),
                h(
                  'dd',
                  {
                    title:
                      lastCompactAt === undefined
                        ? t('compactionHint')
                        : `${t('compactionHint')} · ${new Date(lastCompactAt).toLocaleString()}`
                  },
                  countText
                )
              )
            )
          )
          if (biliOwns) {
            // bili 接管：滑条与「立即压缩」都失效，只报一行状态。
            rows.push(
              h(
                'p',
                { className: `dcc-note ${biliLive ? 'dcc-note-ok' : 'dcc-note-error'}`, key: 'bili' },
                biliLive ? t('biliOwned') : t('biliMissing')
              )
            )
          } else {
            rows.push(
              h(
                'div',
                { className: 'dcc-row', key: 'threshold' },
                h('span', null, t('thresholdLabel')),
                h('span', { className: 'dcc-percent' }, `${thresholdPercent}%`)
              )
            )
            rows.push(
              h('input', {
                key: 'slider',
                className: 'dcc-slider',
                type: 'range',
                min: 1,
                max: 99,
                step: 1,
                value: thresholdPercent,
                disabled: remote.known === false,
                'aria-label': t('thresholdLabel'),
                onChange: onSlide
              })
            )
            rows.push(
              h(
                'p',
                { className: 'dcc-hint', key: 'hint' },
                thresholdTokens === undefined
                  ? t('thresholdHintNoTokens', { percent: thresholdPercent })
                  : t('thresholdHint', { percent: thresholdPercent, tokens: shortTokens(thresholdTokens) })
              )
            )
            // 阈值是按对话预设存的：写清这一格属于谁、别的预设用多少，以及怎么退回默认。
            // 会话没就绪时这一格只说「还没准备好」——不能谎称「这个会话没有预设」，
            // 否则用户会以为阈值被存成了一个独立值。
            const presetText = []
            if (remote.known === false) {
              presetText.push(t('sessionUnknown'))
            } else {
              presetText.push(
                remote.presetName === undefined
                  ? t('presetNoPreset')
                  : t('presetScoped', { preset: remote.presetName })
              )
              if (remote.presetThreshold === undefined) {
                presetText.push(` ${t('presetUsingDefault', { percent: defaultPercent })}`)
              } else {
                presetText.push(
                  h(
                    'button',
                    { key: 'reset', type: 'button', className: 'dcc-link', onClick: resetThreshold },
                    t('resetToDefault', { percent: defaultPercent })
                  )
                )
              }
            }
            rows.push(h('p', { className: 'dcc-hint dcc-preset', key: 'preset' }, presetText))
          }
          // 会话正在跑：官方 /compact 一定拒绝，直接把原因写在按钮上方并把按钮变灰。
          if (remote.busy) {
            rows.push(
              h('p', { className: 'dcc-hint', key: 'busy' }, t('busyHint'))
            )
          }
          rows.push(
            h(
              'div',
              { className: 'dcc-actions', key: 'actions' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'dcc-btn dcc-btn-primary',
                  disabled: busy || biliOwns || remote.busy || remote.known === false,
                  onClick: runNow
                },
                busy ? t('compacting') : t('compactNow')
              ),
              note === null ? null : h('span', { className: `dcc-note dcc-note-${note.kind}` }, note.text)
            )
          )
  
          const panel = h(
            'div',
            {
              ref: panelRef,
              className: 'dcc-panel',
              role: 'dialog',
              tabIndex: -1,
              'aria-label': t('ctxUsed'),
              style: position ?? { visibility: 'hidden', left: 0, top: 0 }
            },
            rows
          )
          children.push(
            createPortal !== null && typeof document !== 'undefined'
              ? createPortal(panel, document.body)
              : h('div', { key: 'panel' }, panel)
          )
        }
  
        return h('div', { className: 'dcc-root' }, children)
      }
  
      // ------------------------------------------------------------------
      // 发送方式：插话 / 排队
      //
      // 这两档**不是**插件自己发明的一套投递逻辑：它就是 DSH 自己的那个「Enter 行为」
      // 设置（`ui-conversation` 命名空间的 `busyEnter`，设置 → 通用里那一行）。
      // 绑同一份配置的好处是永远不会两边打架：输入框 Enter、发送按钮的投递方式本来
      // 就是读它算出来的，所以这里只负责把开关摆到发送按钮下面、并让它看起来像回事。
      //
      // 压缩需要空闲会话。由 Host 原子地判断立即执行或排队，普通消息仍按 busyEnter 投递。
      // ------------------------------------------------------------------
  
      /** DSH 谈画面板设置的命名空间与字段（改名就得跟着官方走）。 */
      const MODE_NS = 'ui-conversation'
      const MODE_FIELD = 'busyEnter'
      /** 在发送按钮上悬停多久才展开两档选择器（毫秒）。 */
      const MODE_HOVER_DELAY = 180
      /** 指针离开「安全区」后多久收起（毫秒）。50ms ≈ 三帧：走开就没了，手抖穿出去一下还不算走开。 */
      const MODE_CLOSE_GRACE = 50
      /** 判定「还在里面」时向外放宽的像素：手抖、一两像素的缝都不该让面板闪掉。 */
      const MODE_SAFE_PAD = 12
      /** 打开判定沿发送按钮向外放宽的像素。 */
      const MODE_BUTTON_PAD = 8
      /** 选择器面板的尺寸（与 CSS 保持一致，命中判定也用它）。 */
      const MODE_PANEL_WIDTH = 106
      const MODE_PANEL_HEIGHT = 62
      /** 两档是绕左边中点旋转 ±9° 张开的，右端会甩出矩形框这么高（命中判定得算上）。 */
      const MODE_FAN_SPREAD = Math.ceil(MODE_PANEL_WIDTH * Math.sin((9 * Math.PI) / 180))
  
      /**
       * 发送方式的实时来源。
       *
       * 只认 Host 那一份配置：`configForms.get('ui-conversation')` 就是设置页里
       * 「Enter 行为」那一行的同一个表单对象，写它等于用户在设置页里点一下。
       */
      const modeStore = {
        form: null,
        value: 'steer',
        ready: false,
        defaultApplied: false,
        listeners: new Set(),
        emit() {
          for (const listener of [...this.listeners]) {
            try {
              listener(this.value)
            } catch {
              // 监听方出错不能影响发送方式本身。
            }
          }
        },
        get() {
          return this.value
        },
        subscribe(listener) {
          this.listeners.add(listener)
          return () => {
            this.listeners.delete(listener)
          }
        },
        bind(form) {
          // A re-bind without an unbind used to leave the previous form's
          // subscription alive forever: every settings-form rebuild added one
          // more listener that kept syncing into the same store.
          this.unbind()
          this.form = form
          let unsubscribe = () => {}
          const sync = () => {
            let snapshot
            try {
              snapshot = form.getSnapshot()
            } catch {
              return
            }
            if (snapshot === undefined || snapshot.status !== 'ready') return
            const next = snapshot.value?.busyEnter === 'queue' ? 'queue' : 'steer'
            this.ready = true
            if (next !== this.value) {
              this.value = next
              this.emit()
            }
            // 「默认插话」：用户从没在这个字段上表过态（user 层没有这个键）而当前是排队时，
            // 补写一次 steer。写过之后这一行就归用户了，往后无论怎么切都不再自动改。
            if (this.defaultApplied || next !== 'queue') return
            const posted = snapshot.user
            const explicit = posted !== null && typeof posted === 'object' && MODE_FIELD in posted
            this.defaultApplied = true
            if (explicit) return
            this.value = 'steer'
            this.emit()
            try {
              Promise.resolve(form.set(MODE_FIELD, 'steer')).catch(() => {})
            } catch {
              // 表单已经失效：界面上先按插话显示，下次 sync 会纠正回来。
            }
          }
          try {
            unsubscribe = form.subscribe(sync) ?? unsubscribe
          } catch {
            unsubscribe = () => {}
          }
          this.unsubscribe = unsubscribe
          sync()
        },
        unbind() {
          try {
            this.unsubscribe?.()
          } catch {
            // 表单已经随服务走了。
          }
          this.unsubscribe = undefined
          this.form = null
          this.ready = false
        },
        set(next) {
          if (next !== 'steer' && next !== 'queue') return
          this.defaultApplied = true
          if (this.value === next) return
          this.value = next
          this.emit()
          const form = this.form
          if (form === null) return
          // 写入是排队 + 异步的：失败只影响下一次打开时的显示，下一次 sync 会纠正回来。
          try {
            Promise.resolve(form.set(MODE_FIELD, next)).catch(() => {})
          } catch {
            // 同上：界面先按新值显示。
          }
        }
      }
  
      /** 一次性提示（切换成功、压缩已排队…）：挂在开关上方，2.6 秒后自己消失。 */
      const flashStore = {
        value: null,
        seq: 0,
        listeners: new Set(),
        timer: 0,
        get() {
          return this.value
        },
        subscribe(listener) {
          this.listeners.add(listener)
          return () => {
            this.listeners.delete(listener)
          }
        },
        clear() {
          if (this.timer !== 0) clearTimeout(this.timer)
          this.timer = 0
          if (this.value === null) return
          this.value = null
          for (const listener of [...this.listeners]) {
            try {
              listener(null)
            } catch {
              // 同上。
            }
          }
        },
        show(text, ms = 2600) {
          if (typeof text !== 'string' || text === '') return
          if (this.timer !== 0) clearTimeout(this.timer)
          this.seq += 1
          this.value = { text, seq: this.seq }
          for (const listener of [...this.listeners]) {
            try {
              listener(this.value)
            } catch {
              // 同上。
            }
          }
          this.timer = setTimeout(() => this.clear(), ms)
          this.timer?.unref?.()
        }
      }
  
      /** 当前会话是否有一条排队中的压缩（输入框上方的排队提示条读它）。 */
      const queueStore = {
        sessionId: null,
        queued: false,
        listeners: new Set(),
        subscribe(listener) {
          this.listeners.add(listener)
          return () => {
            this.listeners.delete(listener)
          }
        },
        set(sessionId, queued) {
          if (this.sessionId === sessionId && this.queued === queued) return
          this.sessionId = sessionId
          this.queued = queued === true
          for (const listener of [...this.listeners]) {
            try {
              listener()
            } catch {
              // 同上。
            }
          }
        }
      }
  
      /**
       * 官方发送按钮：卡片里的最后一个 `button.primary`（发送/停止都是它，官方组件没有插槽）。
       * @returns {HTMLElement | null} 量不到（未挂载、无会话）时为 null
       */
      function findSendButton() {
        if (typeof document === 'undefined') return null
        const cards = document.querySelectorAll('[data-composer-card]')
        let found = null
        for (const card of cards) {
          const buttons = card.querySelectorAll('button[class*="primary"]')
          if (buttons.length === 0) continue
          const last = buttons[buttons.length - 1]
          const rect = last.getBoundingClientRect()
          if (rect.width <= 0 || rect.height <= 0) continue
          found = last
        }
        return found
      }
  
      /**
       * 把 DOMRect / `{left,top,width,height}` 统一成左上右下四边。
       * @param rect - 任意盒子
       * @returns {{left:number,top:number,right:number,bottom:number}}
       */
      function boxOf(rect) {
        return {
          left: rect.left,
          top: rect.top,
          right: typeof rect.right === 'number' ? rect.right : rect.left + rect.width,
          bottom: typeof rect.bottom === 'number' ? rect.bottom : rect.top + rect.height
        }
      }
  
      /**
       * 点是否落在盒子里（`pad` 为正即向外放宽）。
       * @param x - clientX
       * @param y - clientY
       * @param box - 盒子
       * @param pad - 外扩像素
       */
      function inBox(x, y, box, pad) {
        return x >= box.left - pad && x <= box.right + pad && y >= box.top - pad && y <= box.bottom + pad
      }
  
      /**
       * 若干盒子的并集（跳过 null）。
       * @param boxes - 盒子数组
       * @returns 并集盒子；全空时为 null
       */
      function unionBox(boxes) {
        let out = null
        for (const box of boxes) {
          if (box === null || box === undefined) continue
          out = out === null
            ? { left: box.left, top: box.top, right: box.right, bottom: box.bottom }
            : {
                left: Math.min(out.left, box.left),
                top: Math.min(out.top, box.top),
                right: Math.max(out.right, box.right),
                bottom: Math.max(out.bottom, box.bottom)
              }
        }
        return out
      }
  
      /**
       * 两档选择器的几何：贴在发送按钮右侧、竖直居中，靠边时收进视口。
       * 命中判定与渲染共用这一个函数，所以「看到的位置」就是「能点到的位置」。
       * @param {{left:number,right:number,top:number,bottom:number}} anchor
       */
      function panelBoxOf(anchor) {
        const margin = 10
        const viewportWidth = typeof window === 'undefined' ? 0 : window.innerWidth
        const viewportHeight = typeof window === 'undefined' ? 0 : window.innerHeight
        const left = Math.max(margin, Math.min(anchor.right + 10, viewportWidth - MODE_PANEL_WIDTH - margin))
        const center = anchor.top + (anchor.bottom - anchor.top) / 2
        const top = Math.max(margin, Math.min(center - MODE_PANEL_HEIGHT / 2, viewportHeight - MODE_PANEL_HEIGHT - margin))
        return { left, top, width: MODE_PANEL_WIDTH, height: MODE_PANEL_HEIGHT }
      }
  
      /** 图标：闪电 = 插话，行 = 排队。 */
      const MODE_ICONS = {
        steer: h(
          'svg',
          { viewBox: '0 0 12 12', width: 12, height: 12, 'aria-hidden': 'true' },
          h('path', { d: 'M6.9 0.4 1.9 6.9h3L5.1 11.6l5-6.5H7.1z', fill: 'currentColor' })
        ),
        queue: h(
          'svg',
          { viewBox: '0 0 12 12', width: 12, height: 12, 'aria-hidden': 'true' },
          h('path', { d: 'M1.6 2.2h8.8v1.4H1.6zM1.6 5.3h8.8v1.4H1.6zM1.6 8.4h5.3v1.4H1.6z', fill: 'currentColor' })
        )
      }
  
      /**
       * `/compact` 的接管点（`ctx.commandUi.decorate` 的 action）。
       *
       * 空闲时直接执行，忙时只入队一次，避免先在会话里留下一条失败的命令。
       *
       * @param ctx - 注入了 `commandUi`/`remote.commands` 的上下文
       * @param session - 触发这次命令的会话上下文
       */
      async function onCompactCommand(ctx, session) {
        const sessionId = session?.sessionId
        if (typeof sessionId !== 'string' || sessionId === '') return
        const payload = await call('compact/queue', { sessionId })
        if (payload?.ok === true) {
          queueStore.set(sessionId, payload.queued === true)
          flashStore.show(
            payload.queued === true
              ? payload.already === true
                ? '压缩已经在排队了，本轮结束后执行。'
                : '压缩已排队，本轮结束后自动执行。'
              : '已开始压缩。'
          )
          return
        }
        // 路由不在（Host 半边没装上）时退回官方路径：宁可吃一句 busy，也不要静默把命令吞掉。
        const transport = payload?.status === 404 || payload?.status === 405
        if (transport) {
          try {
            const result = await ctx.remote.commands.execute(sessionId, '/compact', [])
            const command = result?.value?.result ?? result?.value ?? result?.result
            flashStore.show(command?.text ?? result?.error?.message ?? '没有收到压缩结果。')
          } catch (error) {
            flashStore.show(error instanceof Error ? error.message : String(error))
          }
          return
        }
        flashStore.show(payload?.message || '未收到压缩状态，请查看当前会话。')
      }
  
      /**
       * 发送按钮下面那枚小开关 + 悬停展开的两档选择器。
       *
       * 位置全是量出来的：官方发送按钮是别的包的组件、没有插槽可挂，所以这里用
       * portal + fixed 定位贴上去（不会挤动官方布局）。悬停 180ms 才展开 —— 平时完全不挡路，
       * 想切换时把指针停在发送上就出来；展开后指针往右挪到任意一档都不会被判成离开，
       * 真移开则 50ms 就收（`MODE_CLOSE_GRACE`），不留残影。
       *
       * @param props - 槽位运行时（locale 由注入的 `t` 提供）
       */
      function ModeControl(props) {
        const t = props.t
        const [mode, setMode] = React.useState(modeStore.get())
        React.useEffect(() => modeStore.subscribe(setMode), [])
        const [flash, setFlash] = React.useState(flashStore.get())
        React.useEffect(() => flashStore.subscribe(setFlash), [])
  
        // 发送按钮的几何：每 240ms 量一次，变了才 setState（比监听无数个 resize 稳）。
        const [anchor, setAnchor] = React.useState(null)
        React.useEffect(() => {
          if (typeof window === 'undefined') return undefined
          let timer = 0
          let last = ''
          let misses = 0
          const measure = () => {
            const button = findSendButton()
            if (button === null) {
              // 发送按钮会短暂缺席（重渲染、发完清空草稿那一拍），一次没量到就把面板整个拆掉
              // 太脆了：连续 3 次（≈0.7s）都量不到才认它真的没了，此前保持原位不动。
              misses += 1
              if (misses >= 3 && last !== '') {
                last = ''
                setAnchor(null)
              }
            } else {
              misses = 0
              const rect = button.getBoundingClientRect()
              const card = button.closest('[data-composer-card]')
              const cardBottom = card === null ? rect.bottom : card.getBoundingClientRect().bottom
              const key = `${Math.round(rect.left)},${Math.round(rect.top)},${Math.round(rect.right)},${Math.round(rect.bottom)},${Math.round(cardBottom)}`
              if (key !== last) {
                last = key
                setAnchor({ left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, cardBottom })
              }
            }
            timer = window.setTimeout(measure, 240)
          }
          measure()
          return () => window.clearTimeout(timer)
        }, [])
  
        const [open, setOpen] = React.useState(false)
        const [entered, setEntered] = React.useState(false)
        const [mounted, setMounted] = React.useState(false)
        const openRef = React.useRef(false)
        openRef.current = open
        const panelRef = React.useRef(null)
        const segmentsRef = React.useRef([])
        const hoverApi = React.useRef({ cancelClose: () => {} })
  
        // 发送按钮真的没了（切走了会话、换了布局）才把面板收起来。
        React.useEffect(() => {
          if (anchor === null) setOpen(false)
        }, [anchor])
  
        // 展开/收起：先挂上再下一帧加 data-open，CSS 过渡才有起手式。
        React.useEffect(() => {
          if (open) {
            setMounted(true)
            let first = 0
            let second = 0
            first = window.requestAnimationFrame(() => {
              second = window.requestAnimationFrame(() => setEntered(true))
            })
            return () => {
              window.cancelAnimationFrame(first)
              window.cancelAnimationFrame(second)
            }
          }
          setEntered(false)
          const timer = window.setTimeout(() => setMounted(false), 160)
          return () => window.clearTimeout(timer)
        }, [open])
  
        // 悬停判定分两件事：怎么**打开**、以及怎么才肯**收起**。
        //
        // 打开只认发送按钮（外扩 8px）+ 停留 MODE_HOVER_DELAY，平时完全不挡路。
        // 收起则按「安全区」算：按钮、完整的扇形、以及两档按钮**旋转之后的真实矩形**的并集，
        // 再外扩 MODE_SAFE_PAD。这一步是必须的 —— 人字形是绕左边中点转 ±9° 张开的，
        // 右端比面板矩形高出/低出十几个像素（MODE_FAN_SPREAD）。早先只按矩形判定，
        // 指针顺着下沿往「排队」那档滑，半路就被判成「已经离开」，面板当场收走。
        // 安全区是连续的（按钮和扇形之间没有缝），所以只要指针还在往里走就不会误判，
        // 于是宽限可以压到 MODE_CLOSE_GRACE=50ms：一离开就收，不拖泥带水。
        React.useEffect(() => {
          if (anchor === null || typeof document === 'undefined') return undefined
          let openTimer = 0
          let closeTimer = 0
          const cache = { at: 0, box: null }
          const cancelOpen = () => {
            if (openTimer !== 0) {
              window.clearTimeout(openTimer)
              openTimer = 0
            }
          }
          const cancelClose = () => {
            if (closeTimer !== 0) {
              window.clearTimeout(closeTimer)
              closeTimer = 0
            }
          }
          /** 50ms 后才真收：走开就没了，但手抖穿出去一下不算走开。 */
          const scheduleClose = (delay = MODE_CLOSE_GRACE) => {
            cancelOpen()
            cancelClose()
            closeTimer = window.setTimeout(() => {
              closeTimer = 0
              setOpen(false)
            }, delay)
          }
          /**
           * 展开后「还算在里面」的区域：按钮 ∪ 完整的扇形 ∪ 量到的真实矩形，再外扩。
           * 100ms 内的结果复用：指针每次移动都布局一遍没必要，50ms 的宽限比它长即可。
           */
          const safeBox = () => {
            const now = Date.now()
            if (cache.box !== null && now - cache.at < 100) return cache.box
            // 先用**算出来的**完整扇形占位：张开动画是 scaleX(.05)→1，
            // 动画途中量到的两档还是细条，按它取并集会让判定比最终看到的窄一圈。
            const panel = panelBoxOf(anchor)
            const boxes = [
              boxOf(anchor),
              {
                left: panel.left,
                top: panel.top - MODE_FAN_SPREAD,
                right: panel.left + panel.width,
                bottom: panel.top + panel.height + MODE_FAN_SPREAD
              }
            ]
            // 空矩形（`display:none`、已经摘掉的节点量出来是 0）不能算进来：它是左上角
            // 的一个点，取并集会把安全区一路拉到屏幕角上，面板就再也不收了。
            const pushRect = (rect) => {
              const box = boxOf(rect)
              if (box.right - box.left > 0 && box.bottom - box.top > 0) boxes.push(box)
            }
            const node = panelRef.current
            if (node !== null && node !== undefined) pushRect(node.getBoundingClientRect())
            for (const segment of segmentsRef.current) {
              if (segment !== null && segment !== undefined) pushRect(segment.getBoundingClientRect())
            }
            const union = unionBox(boxes) ?? boxOf(anchor)
            cache.at = now
            cache.box = {
              left: union.left - MODE_SAFE_PAD,
              top: union.top - MODE_SAFE_PAD,
              right: union.right + MODE_SAFE_PAD,
              bottom: union.bottom + MODE_SAFE_PAD
            }
            return cache.box
          }
          const onMove = (event) => {
            const { clientX: x, clientY: y } = event
            if (inBox(x, y, anchor, MODE_BUTTON_PAD)) {
              cancelClose()
              if (!openRef.current && openTimer === 0) {
                openTimer = window.setTimeout(() => {
                  openTimer = 0
                  setOpen(true)
                }, MODE_HOVER_DELAY)
              }
              return
            }
            // 已经展开：还在安全区里就只是「取消收起」，不再重新计时。
            if (openRef.current && inBox(x, y, safeBox(), 0)) {
              cancelClose()
              return
            }
            cancelOpen()
            if (openRef.current) scheduleClose()
          }
          const onDown = (event) => {
            const panel = panelRef.current
            if (panel !== null && panel.contains(event.target)) return
            cancelOpen()
            cancelClose()
            setOpen(false)
          }
          const onKey = (event) => {
            if (event.key !== 'Escape' || !openRef.current) return
            cancelOpen()
            cancelClose()
            setOpen(false)
          }
          hoverApi.current = { cancelClose }
          // 捕获阶段：页面里有些组件会在自己的 pointermove 里 stopPropagation，
          // 挂在冒泡阶段就会漏事件（漏了就会在错误的位置判成「离开」）。
          document.addEventListener('pointermove', onMove, { passive: true, capture: true })
          document.addEventListener('pointerdown', onDown, true)
          document.addEventListener('keydown', onKey)
          return () => {
            document.removeEventListener('pointermove', onMove, { capture: true })
            document.removeEventListener('pointerdown', onDown, true)
            document.removeEventListener('keydown', onKey)
            cancelOpen()
            cancelClose()
            hoverApi.current = { cancelClose: () => {} }
          }
        }, [anchor])
  
        React.useEffect(() => () => flashStore.clear(), [])
  
        const labelOf = (value) => t(value === 'queue' ? 'modeQueue' : 'modeInterject')
        const choose = (next) => {
          setOpen(false)
          modeStore.set(next)
          flashStore.show(t('modeSaved', { name: labelOf(next) }))
        }
  
        const style = h('style', { key: 'style' }, MODE_CSS)
        if (anchor === null) return style
  
        const pill = createPortal !== null
          ? createPortal(
              h(
                'div',
                {
                  key: 'pill',
                  className: 'dcc-mode-root',
                  style: {
                    right: Math.max(8, Math.round((window.innerWidth || 0) - anchor.right)),
                    top: Math.round(anchor.cardBottom + 2)
                  }
                },
                flash === null ? null : h('span', { key: flash.seq, className: 'dcc-mode-flash' }, flash.text),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dcc-mode-pill',
                    'data-mode': mode,
                    role: 'switch',
                    'aria-checked': mode === 'steer' ? 'true' : 'false',
                    'aria-label': `${t('modeTitle')}：${labelOf(mode)}`,
                    title: `${t('modeTitle')}：${labelOf(mode)}`,
                    onClick: () => choose(mode === 'steer' ? 'queue' : 'steer')
                  },
                  h('span', { key: 'dot', className: 'dcc-mode-dot' }),
                  h('span', { key: 'label' }, labelOf(mode))
                )
              ),
              document.body
            )
          : null
  
        const panel = mounted && anchor !== null && createPortal !== null
          ? createPortal(
              h(
                'div',
                {
                  key: 'panel',
                  ref: panelRef,
                  className: 'dcc-mode-panel',
                  'data-open': entered ? 'true' : 'false',
                  role: 'radiogroup',
                  'aria-label': t('modeTitle'),
                  style: panelBoxOf(anchor),
                  // 只留「进来就算还在」：离开交给全局的 pointermove 判定。
                  // 从前这里还挂了 onPointerLeave → scheduleClose，结果指针停在
                  // 「面板外、安全区内」的那圈余量上（比如两档之间的缝、旋转甩出去
                  // 的边）时，一次 leave 就悄悄起了收起定时器，人还没动面板就没了。
                  onPointerEnter: () => hoverApi.current.cancelClose()
                },
                ['steer', 'queue'].map((value, index) =>
                  h(
                    'button',
                    {
                      key: value,
                      ref: (node) => {
                        // 留着量真实矩形：旋转后的盒子才是「看得见、点得到」的范围。
                        segmentsRef.current[index] = node ?? null
                      },
                      type: 'button',
                      className: `dcc-mode-seg${mode === value ? ' dcc-mode-on' : ''}`,
                      'data-mode': value,
                      role: 'radio',
                      'aria-checked': mode === value ? 'true' : 'false',
                      title: t(value === 'queue' ? 'modeQueueHint' : 'modeInterjectHint'),
                      onClick: () => choose(value)
                    },
                    MODE_ICONS[value],
                    h('span', { key: 'label' }, labelOf(value))
                  )
                )
              ),
              document.body
            )
          : null
  
        return [style, pill, panel]
      }
  
      /**
       * 输入框上方的「压缩已排队」提示条：排队的东西不该悄无声息地待着。
       * 数据来自同一份 Host 状态路由（有本地事件时立刻更新，没有就每 4 秒对一次）。
       */
      function QueuedStrip(props) {
        const t = props.t
        const sessionId = props.sessionId
        const [tick, bump] = React.useState(0)
        const [busy, setBusy] = React.useState(false)
        React.useEffect(() => queueStore.subscribe(() => bump((n) => n + 1)), [])
        React.useEffect(() => {
          if (typeof sessionId !== 'string' || sessionId === '') return undefined
          let stopped = false
          let timer = 0
          const poll = async () => {
            const payload = await call('compact/state', { sessionId })
            if (stopped) return
            if (payload?.ok === true) queueStore.set(sessionId, payload.queued === true)
            timer = window.setTimeout(poll, typeof document !== 'undefined' && document.hidden ? 20000 : 4000)
          }
          void poll()
          return () => {
            stopped = true
            window.clearTimeout(timer)
          }
        }, [sessionId])
        void tick
        if (queueStore.sessionId !== sessionId || queueStore.queued !== true) return null
        const cancel = async () => {
          setBusy(true)
          const payload = await call('compact/cancel', { sessionId })
          setBusy(false)
          if (payload?.ok === true) {
            queueStore.set(sessionId, false)
            flashStore.show(t('compactCancelled'))
          }
        }
        return h(
          'div',
          { className: 'dcc-queue' },
          h('style', { key: 'style' }, MODE_CSS),
          h('span', { key: 'dot', className: 'dcc-queue-dot' }),
          h('span', { key: 'text', className: 'dcc-queue-text' }, t('compactQueueStrip')),
          h('button', { key: 'cancel', type: 'button', className: 'dcc-queue-cancel', disabled: busy, onClick: cancel }, t('compactQueueCancel'))
        )
      }
  
      return {
        inject: ['slots', 'locale'],
        apply(ctx) {
          const t = ctx.locale.bind(NS)
          ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'compact-panel: copy dictionaries')
          // 上下文占用：官方那个计量器没有槽位可扩展，这里顶替它的位置渲染同款，
          // 弹窗里多出阈值滑条、压缩次数与「立即压缩」。投影与翻译器由槽位框架注入。
          ctx.slots.inject('conversation.composer.dock', () =>
            ctx.slots.register(
              {
                name: 'conversation.composer.dock',
                id: 'compact-panel-context',
                order: 0,
                locale: NS,
                inject: (sessionId) => ({ sessionId })
              },
              (props) => h(ContextMeterPlus, { ...props, sessionId: props?.sessionId, t })
            )
          )
  
          // 发送方式绑到 DSH 自己的「Enter 行为」设置上：不另外发明一套投递逻辑，
          // 否则输入框 Enter、发送按钮、设置页三处必然会各说各的。
          ctx.inject(['configForms'], (scope) => {
            scope.effect(() => {
              let form
              try {
                form = scope.configForms.get(MODE_NS)
              } catch {
                form = undefined
              }
              if (form === undefined) return () => {}
              modeStore.bind(form)
              return () => modeStore.unbind()
            }, 'compact-panel: send mode')
          })
  
          // 排队模式下的 `/compact`：把这条命令变成「到点再执行」的排队消息。
          // 用 decoration 而不是另注册一个命令：官方 `/compact` 的目录行、参数校验、
          // command/run·done 生命周期全部保持原样，只接管「不带参数回车 / 菜单里点它」。
          ctx.inject(['commandUi', 'remote', 'remote.commands'], (scope) => {
            scope.effect(() => {
              // 命令面板没在（或换了实现）时宁可什么都不做：装饰器只是增强，
              // 抛出去会把整个客户端插件带下水，圆环与发送方式一起没了。
              if (typeof scope.commandUi?.decorate !== 'function') return () => {}
              let dispose
              try {
                dispose = scope.commandUi.decorate({
                  name: 'compact',
                  available: (session) => typeof session?.sessionId === 'string' && session.sessionId !== '',
                  ui: { kind: 'action', run: (session) => { void onCompactCommand(scope, session) } }
                })
              } catch {
                return () => {}
              }
              return () => {
                try {
                  dispose()
                } catch {
                  // 命令目录已经随插件走了。
                }
              }
            }, 'compact-panel: /compact decoration')
          })
  
          // 发送按钮下面那枚「插话/排队」小开关（含悬停展开的两档选择器）。
          ctx.slots.inject('conversation.input.right', () =>
            ctx.slots.register(
              {
                name: 'conversation.input.right',
                id: 'compact-panel-mode',
                order: 90,
                locale: NS,
                inject: (sessionId) => ({ sessionId })
              },
              (props) => h(ModeControl, { ...props, t })
            )
          )
  
          // 排队中的压缩：输入框上方的提示条（可取消），免得队列静悄悄待在后台。
          ctx.slots.inject('conversation.input.dock', () =>
            ctx.slots.register(
              {
                name: 'conversation.input.dock',
                id: 'compact-panel-queue',
                order: 0,
                locale: NS,
                inject: (sessionId) => ({ sessionId })
              },
              (props) => h(QueuedStrip, { ...props, sessionId: props?.sessionId, t })
            )
          )
        }
      }
      }

    // ── 子代理模型：会话面板「子代理模型」分栏 + 子会话头部的模型标签
    //
    // 为什么需要它：官方子代理目录（ui-subagent）每一行只画「描述 / 名字 / 模式 /
    // 活动状态 / token / 时长」，从不画模型；子代理身份投影（dsh-subagent 的 `subagent`
    // key）在折叠 `subagent/descriptor` 时又只保留 mode 与 label，
    // `agentProvider / agentModel / agentReasoningEffort` 当场丢掉——目录行自己的投影里
    // 根本没有模型可画。
    //
    // 但模型其实一直在日志里：每个子会话自己的 `request/header` 记着每一次请求实际
    // 用的路由，官方 `modelSelection` 投影把它折成 `{ lastUsed, next }`；目录菜单打开时
    // 官方 `prepareCatalog` 会对每个直接子会话调 `refreshProjections`，读的是**完整**
    // 投影集（不是摘要键），所以 `modelSelection` 已经躺在浏览器的
    // `projectionsBySession[childId].values` 里，只是没人把它画出来。
    //
    // 这里只做「画出来」这一件事：不加 Host 半边、不写新投影、不改官方行。
    //   1. 会话面板里新增一个静态分栏（`conversation.session.panel.section`），按目录
    //      顺序列出「子代理 → 模型 · 推理强度」；官方树已经展开过的下级也一并列出；
    //      0.2.2-rc.3 起子代理条目整体搬进会话面板，旧的目录菜单页脚槽位
    //      （`…header.actions.subagent.footer`）已随那个菜单一起删除；
    //   2. 当前打开的会话本身是子代理时，头部补一枚模型标签——官方对「有地址的
    //      子代理会话」刻意不提供 /model 与输入框选择器，于是看子代理对话时
    //      哪儿都看不到它在用哪个模型。
    function installSubagentModelsUi(require) {

      const React = require('react')
      const h = React.createElement
      const { createSnapshotStore } = require('@deepseek-ai/dsh-client-store')

      /** Locale namespace owned by this feature. */
      const NS = 'subagent-models'
      /** Session-panel section list (list kind: it requires `id`, `order` and `label`). */
      const SECTION_SLOT = 'conversation.session.panel.section'
      /** Title-adjacent header actions; the official catalog trigger sits at order 10. */
      const HEADER_SLOT = 'conversation.session.header.actions'
      /** Right after the subagent catalog trigger (10), before background jobs (20). */
      const HEADER_ORDER = 12
      /** Section order: right after the built-in Environment section (0). */
      const SECTION_ORDER = 10

      const zh = {
        title: '子代理模型',
        count: '{agents} 个子代理',
        summaryOne: '{agents} 个子代理 · 同一种模型',
        summary: '{agents} 个子代理 · {models} 种模型',
        currentTitle: '这个子代理最近一次请求使用的模型：{route}',
        currentPendingTitle: '这个子代理还没有发过请求，将使用：{route}',
        plannedRoute: '将使用 {route}',
        noRequest: '尚未发起请求',
        loading: '读取中…',
        unread: '未读取',
        failed: '读取失败',
        external: '外部执行',
      }

      const en = {
        title: 'Subagent models',
        count: '{agents} subagents',
        summaryOne: '{agents} subagents · one model',
        summary: '{agents} subagents · {models} models',
        currentTitle: "Model used by this subagent's latest request: {route}",
        currentPendingTitle: 'This subagent has not made a request yet; it will use: {route}',
        plannedRoute: 'Will use {route}',
        noRequest: 'No request yet',
        loading: 'Loading…',
        unread: 'Not loaded',
        failed: 'Read failed',
        external: 'External run',
      }

      /** Display names from the Host's model catalog; empty until loaded, raw ids always work. */
      const EMPTY_NAMES = { status: 'idle', models: {}, providers: {} }

      /** Styles copied from the official catalog's metrics/rows, under this feature's prefix. */
      const MODELS_CSS = `
  .dnm-models{box-sizing:border-box;min-width:0;margin-top:4px;padding:6px 7px 4px;color:var(--dsw-alias-label-primary);font-size:12px;line-height:17px}
  .dnm-summary{margin:0 0 2px;padding-top:2px;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:20px;font-variant-numeric:tabular-nums;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .dnm-list{display:flex;flex-direction:column;margin:0;padding:0;list-style:none}
  .dnm-row{box-sizing:border-box;display:flex;align-items:center;gap:7px;min-height:26px;padding:3px 6px 3px 9px;border-radius:var(--dsw-radius-md);color:var(--dsw-alias-label-primary)}
  @media (hover:hover){.dnm-row:hover{background:var(--dsw-alias-interactive-bg-hover)}}
  .dnm-dot{display:inline-flex;flex:none;align-items:center;justify-content:center;width:14px;height:17px}
  .dnm-dot::before{content:'';width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-idle-primary)}
  .dnm-dot[data-running=true]::before{background:var(--dsw-alias-brand-primary)}
  .dnm-dot[data-external=true]::before{background:0 0;border:1px dashed var(--dsw-alias-state-idle-primary)}
  .dnm-name{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px}
  .dnm-model{flex:none;max-width:58%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary);font-size:11px;line-height:15px;font-variant-numeric:tabular-nums;text-align:right}
  .dnm-model[data-dim=true]{color:var(--dsw-alias-label-tertiary)}
  .dnm-current{display:inline-flex;align-items:center;box-sizing:border-box;max-width:220px;height:20px;padding:0 8px;border-radius:999px;background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary);font-size:12px;line-height:20px;font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
`

      function routeKey(selection) {
        return `${selection.provider}\u0000${selection.model}`
      }

      /** Flatten the Host catalog into O(1) lookups keyed by provider + model. */
      function indexCatalog(catalog) {
        const models = {}
        const providers = {}
        for (const group of catalog?.groups ?? []) {
          providers[group.id] = group.name
          for (const model of group.models ?? []) {
            const efforts = {}
            for (const effort of model.reasoning?.efforts ?? []) efforts[effort.id] = effort.name
            models[routeKey({ provider: group.id, model: model.id })] = { name: model.name, efforts }
          }
        }
        return { status: 'ready', models, providers }
      }

      /**
       * One selection's display text: catalog name (or raw id), the provider only when the
       * same model id lives under several providers in this list (the official routeLabel
       * rule), then the reasoning effort.
       */
      function modelLabel(selection, names, showProvider) {
        const entry = names?.models?.[routeKey(selection)]
        const modelText = entry?.name ?? selection.model
        const effort = selection.reasoningEffort
        const effortText = effort === undefined ? '' : ` · ${entry?.efforts?.[effort] ?? effort}`
        if (!showProvider) return `${modelText}${effortText}`
        const provider = names?.providers?.[selection.provider] ?? selection.provider
        return `${provider}/${modelText}${effortText}`
      }

      /**
       * Walk every catalog level the official tree has already read, starting from the root,
       * and collect one row per descendant in catalog order. Deeper levels appear only once
       * the official tree has expanded them (its own `prepareCatalog` read them), so this
       * never reaches beyond what the browser already holds.
       */
      function collectRows(rootId, projections, byId, statuses) {
        const rows = []
        const seen = new Set()
        const visit = (parentId, depth) => {
          for (const entry of projections?.[parentId]?.values?.subagentCatalog ?? []) {
            if (seen.has(entry.id)) continue
            seen.add(entry.id)
            const child = projections?.[entry.id]
            const running = (statuses?.get?.(entry.id)?.running ?? byId?.[entry.id]?.running) === true
            // The full read wins; a list row's summary values are the same projection folded
            // for sessions whose detail was never attached, so they cover the rest.
            const selection = child?.values?.modelSelection
              ?? byId?.[entry.id]?.projectionValues?.modelSelection ?? null
            rows.push({
              id: entry.id,
              depth,
              entry,
              running,
              // `next` is what the next request will use: the pending choice, else lastUsed.
              lastUsed: selection?.lastUsed ?? null,
              next: selection?.next ?? null,
              state: entry.mode === 'external' ? 'external' : child?.state ?? 'idle',
            })
            if (entry.mode !== 'external') visit(entry.id, depth + 1)
          }
        }
        visit(rootId, 0)
        return rows
      }

      /** The route a row shows: what it actually ran, or the one it is waiting to run. */
      function routeOf(row) {
        return row.lastUsed ?? row.next
      }

      /** A known route that no request has consumed yet. */
      function isPlanned(row) {
        return row.lastUsed === null && row.next !== null
      }

      /** Model text for one row by its read state; a planned route is dimmed like an unknown one. */
      function modelText(row, names, ambiguous, t) {
        if (row.state === 'external') return t('external')
        const route = routeOf(row)
        if (route !== null) return modelLabel(route, names, ambiguous.has(route.model))
        if (row.state === 'ready') return t('noRequest')
        if (row.state === 'loading') return t('loading')
        if (row.state === 'error' || row.state === 'migration-required') return t('failed')
        return t('unread')
      }

      /**
       * The footer section: every loaded descendant with the model its latest request used.
       * Direct children whose projections are still unread get one refresh (the official
       * menu open does the same; `refreshProjections` dedupes in-flight reads).
       */
      function SubagentModelsSection(props) {
        const { sessionId, t } = props
        const useSessions = typeof props.useSessions === 'function' ? props.useSessions : () => undefined
        const useSessionStatus = typeof props.useSessionStatus === 'function' ? props.useSessionStatus : undefined
        const useModelNames = typeof props.useModelNames === 'function' ? props.useModelNames : () => EMPTY_NAMES
        const projections = useSessions((state) => state?.projectionsBySession) ?? {}
        const byId = useSessions((state) => state?.byId) ?? {}
        const statuses = useSessionStatus === undefined ? undefined : useSessionStatus((value) => value)
        const names = useModelNames((state) => state) ?? EMPTY_NAMES
        const rows = React.useMemo(
          () => collectRows(sessionId, projections, byId, statuses),
          [sessionId, projections, byId, statuses],
        )

        // Direct children not read yet: ask once. The key is the id list, so a row that
        // flips to loading does not retrigger, and a newly listed child does.
        const idleKey = rows
          .filter((row) => row.depth === 0 && row.state === 'idle')
          .map((row) => row.id)
          .join('\n')
        const refreshChild = typeof props.refreshChild === 'function' ? props.refreshChild : undefined
        const loadNames = typeof props.loadNames === 'function' ? props.loadNames : undefined
        React.useEffect(() => {
          loadNames?.()
          if (refreshChild === undefined || idleKey === '') return
          for (const id of idleKey.split('\n')) refreshChild(id)
        }, [idleKey])

        if (rows.length === 0) return null

        // The same model id under several providers is ambiguous on screen; those rows
        // keep their provider prefix. A planned route counts here too: it is what the row reads.
        const providersByModel = new Map()
        const routes = new Set()
        for (const row of rows) {
          const route = routeOf(row)
          if (route === null) continue
          routes.add(`${route.provider}/${route.model}`)
          const set = providersByModel.get(route.model) ?? new Set()
          set.add(route.provider)
          providersByModel.set(route.model, set)
        }
        const ambiguous = new Set(
          [...providersByModel].filter(([, providers]) => providers.size > 1).map(([model]) => model),
        )
        const summary = routes.size === 0
          ? t('count', { agents: rows.length })
          : routes.size === 1
            ? t('summaryOne', { agents: rows.length })
            : t('summary', { agents: rows.length, models: routes.size })

        // 分栏标题由会话面板按注册时的 `label` 画，这里只画内容：
        // 一行汇总 + 每个后代一行。空列表时整节返回 null（面板随之隐藏标题）。
        return h('section', {
          className: 'dnm-models',
          'aria-label': t('title'),
          'data-subagent-models': '',
        },
          h('style', { key: 'style' }, MODELS_CSS),
          h('p', { className: 'dnm-summary', key: 'summary' }, summary),
          h('ul', { className: 'dnm-list' }, rows.map((row) => {
            const name = row.entry.name ?? row.entry.label ?? row.entry.id
            const text = modelText(row, names, ambiguous, t)
            const shown = routeOf(row)
            const routeText = shown === null
              ? ''
              : isPlanned(row)
                ? t('plannedRoute', { route: `${shown.provider}/${shown.model}` })
                : `${shown.provider}/${shown.model}`
            const title = row.entry.label !== undefined && row.entry.label !== name
              ? `${row.entry.label}${routeText === '' ? '' : ` — ${routeText}`}`
              : routeText
            return h('li', {
              key: row.id,
              className: 'dnm-row',
              'data-depth': row.depth,
              'data-state': row.state,
              'data-child': row.id,
              style: { paddingLeft: `${9 + row.depth * 16}px` },
              title: title === '' ? undefined : title,
            },
              h('span', {
                className: 'dnm-dot',
                'data-running': row.running ? 'true' : undefined,
                'data-external': row.state === 'external' ? 'true' : undefined,
                'aria-hidden': 'true',
              }),
              h('span', { className: 'dnm-name' }, name),
              h('span', {
                className: 'dnm-model',
                // Dim means "not what it actually ran": unknown, or planned and not yet used.
                'data-dim': row.lastUsed === null ? 'true' : undefined,
              }, text))
          })))
      }

      /**
       * The header pill: the model of the subagent whose conversation is open. Root
       * sessions render nothing (their composer already carries the model selector).
       */
      function CurrentSubagentModel(props) {
        const { sessionId, t } = props
        const useSession = typeof props.useSession === 'function' ? props.useSession : () => null
        const useSessions = typeof props.useSessions === 'function' ? props.useSessions : () => undefined
        const useProjection = typeof props.useProjection === 'function' ? props.useProjection : () => undefined
        const useModelNames = typeof props.useModelNames === 'function' ? props.useModelNames : () => EMPTY_NAMES
        const identity = useSession((session) => session?.subagent ?? null)
        const listed = useSessions((state) => state?.byId?.[sessionId]?.origin === 'subagent') === true
        const selection = useProjection('modelSelection')
        const names = useModelNames((state) => state) ?? EMPTY_NAMES
        const loadNames = typeof props.loadNames === 'function' ? props.loadNames : undefined
        React.useEffect(() => { loadNames?.() }, [])
        if (identity === null && !listed) return null
        const used = selection?.lastUsed ?? null
        const shown = used ?? selection?.next ?? null
        if (shown === null) return null
        const route = `${shown.provider}/${shown.model}`
        // The style sheet is a sibling, not a child: text inside the pill must be only the model.
        return h(React.Fragment, null,
          h('style', { key: 'style' }, MODELS_CSS),
          h('span', {
            key: 'pill',
            className: 'dnm-current',
            title: t(used === null ? 'currentPendingTitle' : 'currentTitle', { route }),
            'data-provider': shown.provider,
            'data-model': shown.model,
            'data-pending': used === null ? 'true' : undefined,
          }, modelLabel(shown, names, false)))
      }

      return {
        inject: ['slots', 'locale', 'sessions'],
        apply(ctx) {
          ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'subagent-models: dictionaries')
          // 分栏标题（`label`）与 `aria-label` 共用同一份文案：`label` 允许给 thunk，
          // 所以切换语言后会话面板重画标题时会跟着变。
          const t = ctx.locale.bind(NS)

          // The Host model catalog only turns ids into the same display names the selector
          // shows; until it lands (or if it never does) rows show raw ids. Invalidated by the
          // same inputs the official selector watches, so a provider added mid-session gets
          // its name on the next open instead of staying a raw id until reload.
          const names = createSnapshotStore(EMPTY_NAMES)
          let catalogLoad = null
          let generation = 0
          const loadCatalog = (remote) => {
            const current = names.getSnapshot()
            if (current.status === 'ready') return Promise.resolve()
            if (catalogLoad !== null) return catalogLoad
            const started = generation
            // Names already on screen stay while reloading; only the status moves.
            names.set({ ...current, status: 'loading' })
            catalogLoad = Promise.resolve()
              // 0.2.3 起模型目录挂在 `models` Remote 命名空间（旧 `session.modelCatalog` 已删）。
              .then(() => remote.models.catalog())
              .then((response) => {
                if (started !== generation) return
                names.set(response.ok ? indexCatalog(response.value) : { ...names.getSnapshot(), status: 'error' })
              })
              .catch(() => {
                if (started === generation) names.set({ ...names.getSnapshot(), status: 'error' })
              })
              .finally(() => {
                if (started === generation) catalogLoad = null
              })
            return catalogLoad
          }
          // Resolves when the attempt is over, so a caller (or a test) can wait on it;
          // components only fire it, they never block on it.
          let loadNames = () => Promise.resolve()
          ctx.inject(['remote', 'remote.models'], (scope) => {
            loadNames = () => loadCatalog(scope.remote)
            // Keep the names, forget the "ready": the next mount reloads (a load still in
            // flight belongs to the old generation and is ignored when it lands).
            const invalidate = () => {
              generation += 1
              catalogLoad = null
              names.set({ ...names.getSnapshot(), status: 'idle' })
            }
            // Not every gateway forwards these; a missing subscriber only costs the reload
            // on model changes, so never let it break activation.
            if (typeof scope.remote.$on === 'function') {
              for (const event of ['llm/adapters-updated', 'llm/models-updated', 'settings/document-updated',
                'credentials/record-updated', 'credentials/reference-updated']) {
                scope.remote.$on(event, invalidate)
              }
            }
            // A reconnect is a new Host generation: its names may not apply here at all.
            if (typeof scope.on === 'function') {
              scope.on('connection/reset', () => {
                invalidate()
                names.set({ ...EMPTY_NAMES, status: 'idle' })
                loadNames()
              })
            }
            loadNames()
          })

          const shared = () => ({ hooks: { modelNames: names }, loadNames: () => loadNames() })

          ctx.slots.inject(SECTION_SLOT, () =>
            ctx.slots.register(
              {
                name: SECTION_SLOT,
                id: 'native-pack-subagent-models',
                // 排在「环境」（0）之后：模型清单属于会话事实，靠前但让环境先说话。
                order: SECTION_ORDER,
                label: () => t('title'),
                locale: NS,
                inject: () => ({
                  ...shared(),
                  refreshChild: (childId) => {
                    try {
                      void ctx.sessions.refreshProjections(childId).catch(() => {})
                    } catch {
                      // 会话服务不在时这一行就停在「未读取」，不影响菜单其它部分。
                    }
                  },
                }),
              },
              (props) => h(SubagentModelsSection, props),
            ),
          )

          ctx.slots.inject(HEADER_SLOT, () =>
            ctx.slots.register(
              {
                name: HEADER_SLOT,
                id: 'native-pack-subagent-model',
                order: HEADER_ORDER,
                locale: NS,
                inject: () => shared(),
              },
              (props) => h(CurrentSubagentModel, props),
            ),
          )
        },
      }
      }

    const parts = [
      installExporterUi(require),
      installTransferUi(require),
      installCompactUi(require),
      installSubagentModelsUi(require),
    ]

    return {
      // Union of every feature's client services. Cordis waits for all of them
      // before apply(); a feature that needs a narrower slice uses ctx.inject.
      inject: ['slots', 'locale', 'contextMenus', 'sessions', 'uiWorkspace'],
      apply(ctx) {
        for (const part of parts) {
          part.apply(ctx)
        }
      },
    }
  },
})
