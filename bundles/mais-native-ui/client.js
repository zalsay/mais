window.__ModuleLoader__.load({
  id: '@mais/native-web-ui',
  factory(require) {
    const React = require('react');
    const namespace = 'mais-native-web';
    const slot = 'sidebar.footer.action';
    const sessionPattern = /^session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
    return {
      inject: ['slots', 'sessions', 'uiWorkspace', 'locale'],
      apply(ctx) {
        const routeId = /^\/mais-dsh\/([A-Za-z0-9_-]{8,80})\/$/.exec(window.location.pathname)?.[1];
        if (!routeId) return;
        const list = ctx.sessions.list;
        const t = ctx.locale.bind(namespace);
        ctx.effect(() => ctx.locale.register(namespace, {
          en: { open: 'Open Mais Bot', unavailable: 'Main session not available', loading: 'Loading Mais Bot' },
          zh: { open: '打开 Mais Bot 主会话', unavailable: '主会话暂不可用', loading: '正在载入 Mais Bot' },
        }), 'mais: register main session labels');

        function MainBotAction({ wide }) {
          const [metadata, setMetadata] = React.useState(null);
          React.useEffect(() => {
            const controller = new AbortController();
            const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
            const read = async () => {
              try {
                const endpoint = `/api/mais-bot/native-web/session?routeId=${encodeURIComponent(routeId)}`;
                const response = await window.fetch(endpoint, { credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal });
                if (!response.ok) throw new Error('No authorized Mais session');
                const value = await response.json();
                if (!controller.signal.aborted) setMetadata({ id: typeof value?.sessionId === 'string' && sessionPattern.test(value.sessionId) ? value.sessionId : null });
              } catch {
                if (!controller.signal.aborted) setMetadata({ id: null });
              }
            };
            void read();
            return () => controller.abort();
          }, []);
          const id = metadata?.id;
          const summary = React.useSyncExternalStore(listener => list.subscribe(listener), () => list.getSnapshot());
          const ready = id && summary.phase === 'ready' && Object.hasOwn(summary.byId, id);
          const blocked = metadata !== null && (!id || (summary.phase === 'ready' && !ready));
          const locale = ctx.locale;
          React.useSyncExternalStore(listener => locale.subscribe(listener), () => locale.getSnapshot());
          const accessible = t(ready ? 'open' : blocked ? 'unavailable' : 'loading');
          return React.createElement('button', {
            type: 'button',
            disabled: !ready,
            title: accessible,
            'aria-label': accessible,
            onClick() {
              const current = list.getSnapshot();
              if (id && current.phase === 'ready' && Object.hasOwn(current.byId, id)) ctx.uiWorkspace.openSession(id);
            },
            style: {
              color: 'var(--dsw-alias-brand-primary)',
              background: 'var(--dsw-alias-bg-layer-2)',
              border: '1px solid var(--dsw-alias-border-l1)',
              borderRadius: 9, padding: '4px 8px', minHeight: 28, cursor: ready ? 'pointer' : 'default',
              opacity: ready ? 1 : 0.55, whiteSpace: 'nowrap',
            },
          }, wide ? 'Mais Bot' : 'M');
        }

        ctx.effect(() => ctx.slots.inject(slot, () => ctx.slots.register({ name: slot, id: namespace, order: 10 }, MainBotAction)), 'mais: branded main session entry');
      },
    };
  },
});
