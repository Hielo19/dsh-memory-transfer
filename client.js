/**
 * memory-transfer Client half.
 *
 * - A hover action on every Session row exports that conversation.
 * - A sidebar-footer action imports an archive.
 * - A Settings section lists conversations, exports the selected ones, and imports.
 * - A root overlay reports the outcome.
 */

window.__ModuleLoader__.load({
  id: '@local/dsh-memory-transfer',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    // -----------------------------------------------------------------------
    // Feedback store shared by the actions and the overlay
    // -----------------------------------------------------------------------
    const listeners = new Set()
    let currentFeedback = null
    let timer = 0

    function pushFeedback(kind, text) {
      currentFeedback = { kind, text }
      for (const listener of listeners) listener()
      clearTimeout(timer)
      timer = setTimeout(() => {
        currentFeedback = null
        for (const listener of listeners) listener()
      }, kind === 'error' ? 9000 : 5000)
    }

    function useFeedback() {
      const [value, setValue] = React.useState(currentFeedback)
      React.useEffect(() => {
        const listener = () => setValue(currentFeedback)
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      }, [])
      return value
    }

    // -----------------------------------------------------------------------
    // Inline artwork
    // -----------------------------------------------------------------------
    function ExportGlyph() {
      return h('svg', {
        width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': true,
      },
      h('path', { d: 'M12 3.5v10' }),
      h('path', { d: 'M7.5 9l4.5 4.5L16.5 9' }),
      h('path', { d: 'M4.5 19.5h15' }))
    }

    function ImportGlyph() {
      return h('svg', {
        width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': true,
      },
      h('path', { d: 'M12 14.5v-10' }),
      h('path', { d: 'M7.5 9L12 4.5 16.5 9' }),
      h('path', { d: 'M4.5 19.5h15' }))
    }

    /**
     * Hover hint in the same dark tone as the host's own system bubble, but
     * positioned deliberately beside the button (so it never covers the row)
     * and shown without the system tooltip's delay.
     */
    const TIP_STYLE = {
      position: 'fixed',
      zIndex: 70,
      padding: '5px 9px',
      borderRadius: '6px',
      background: '#2b2b2b',
      color: '#ffffff',
      boxShadow: '0 4px 16px rgba(0, 0, 0, 0.28)',
      fontSize: '12px',
      lineHeight: 1.4,
      whiteSpace: 'nowrap',
      pointerEvents: 'none',
    }

    function useHoverTip(text, side) {
      const anchorRef = React.useRef(null)
      const [position, setPosition] = React.useState(null)

      const show = React.useCallback(() => {
        const node = anchorRef.current
        if (!node) return
        const rect = node.getBoundingClientRect()
        setPosition(side === 'right'
          ? { top: rect.top + rect.height / 2, left: rect.right + 8, transform: 'translate(0, -50%)' }
          : { top: rect.top + rect.height / 2, left: rect.left - 8, transform: 'translate(-100%, -50%)' })
      }, [side])

      const hide = React.useCallback(() => setPosition(null), [])

      const element = position === null ? null : h('div', {
        style: { ...TIP_STYLE, top: position.top, left: position.left, transform: position.transform },
      }, text)

      return { anchorRef, show, hide, element }
    }

    function iconButtonStyle(hovered) {
      return {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: '24px',
        height: '24px',
        margin: 0,
        padding: 0,
        border: 'none',
        borderRadius: '6px',
        background: hovered ? 'var(--dsw-alias-bg-layer-2)' : 'transparent',
        color: hovered ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-label-secondary)',
        cursor: 'pointer',
        flex: '0 0 auto',
      }
    }

    // -----------------------------------------------------------------------
    // Download helpers
    // -----------------------------------------------------------------------
    function safeId(value) {
      return String(value).replace(/[^A-Za-z0-9_-]/g, '_')
    }

    function handToBrowser(url, filename) {
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = filename
      anchor.click()
    }

    async function preflight(route) {
      const response = await fetch(route, { method: 'HEAD' })
      if (!response.ok) {
        const detail = await response.text().catch(() => '')
        throw new Error(`HTTP ${response.status}${detail ? ` ${detail}` : ''}`)
      }
    }

    // -----------------------------------------------------------------------
    // Import: one sidebar footer action
    // -----------------------------------------------------------------------
    function ImportAction(props) {
      const t = props.t
      const inputRef = React.useRef(null)
      const [hovered, setHovered] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const tip = useHoverTip(t('import.title'), 'right')

      const upload = React.useCallback((event) => {
        const file = event.target.files?.[0]
        event.target.value = ''
        if (!file || busy) return
        setBusy(true)
        void (async () => {
          try {
            const response = await fetch('api/memory-transfer.import', {
              method: 'POST',
              headers: { 'content-type': 'application/zip' },
              body: file,
            })
            const result = await response.json().catch(() => null)
            if (!response.ok || result === null) throw new Error(result?.error ?? `HTTP ${response.status}`)
            if (result.imported.length === 0) {
              const reason = result.skipped?.[0]?.reason
              pushFeedback('warn', `${t('import.empty')}${reason ? ` (${reason})` : ''}`)
            } else {
              pushFeedback('success', t('import.ok').replace('{n}', String(result.imported.length)))
            }
          } catch (error) {
            pushFeedback('error', `${t('import.failed')}: ${error instanceof Error ? error.message : String(error)}`)
          } finally {
            setBusy(false)
          }
        })()
      }, [busy, t])

      return h(React.Fragment, null,
        h('span', { style: { display: 'inline-flex' } },
          h('button', {
            ref: tip.anchorRef,
            type: 'button',
            'aria-label': t('import.title'),
            disabled: busy,
            onClick: () => { if (!busy) inputRef.current?.click() },
            onMouseEnter: () => { setHovered(true); tip.show() },
            onMouseLeave: () => { setHovered(false); tip.hide() },
            style: { ...iconButtonStyle(hovered), opacity: busy ? 0.5 : 1 },
          }, h(ImportGlyph)),
          h('input', {
            ref: inputRef,
            type: 'file',
            accept: '.zip,application/zip',
            onChange: upload,
            style: { display: 'none' },
            tabIndex: -1,
            'aria-hidden': true,
          })),
        tip.element)
    }

    // -----------------------------------------------------------------------
    // Settings section
    // -----------------------------------------------------------------------
    const panelStyles = {
      section: {
        display: 'flex', flexDirection: 'column', gap: '14px',
        fontSize: '13px', color: 'var(--dsw-alias-label-primary)',
      },
      hint: { margin: 0, color: 'var(--dsw-alias-label-secondary)', lineHeight: 1.6 },
      errorHint: { margin: 0, color: 'var(--dsw-alias-state-error-primary)', lineHeight: 1.6 },
      row: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' },
      primaryButton(disabled) {
        return {
          display: 'inline-flex', alignItems: 'center', gap: '8px',
          padding: '7px 14px', borderRadius: '8px', border: 'none',
          background: disabled ? 'var(--dsw-alias-state-idle-primary)' : 'var(--dsw-alias-brand-primary)',
          color: '#ffffff', fontSize: '13px', fontWeight: 500,
          cursor: disabled ? 'not-allowed' : 'pointer',
          opacity: disabled ? 0.6 : 1,
        }
      },
      secondaryButton(disabled) {
        return {
          display: 'inline-flex', alignItems: 'center', gap: '8px',
          padding: '7px 14px', borderRadius: '8px',
          border: '1px solid var(--dsw-alias-border-l1)',
          background: 'var(--dsw-alias-bg-layer-1)',
          color: 'var(--dsw-alias-label-primary)', fontSize: '13px',
          cursor: disabled ? 'not-allowed' : 'pointer',
          opacity: disabled ? 0.6 : 1,
        }
      },
      list: {
        maxHeight: '360px', overflowY: 'auto', borderRadius: '8px',
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-1)',
      },
      item(selected) {
        return {
          display: 'flex', alignItems: 'center', gap: '10px',
          padding: '9px 12px', cursor: 'pointer',
          borderBottom: '1px solid var(--dsw-alias-border-l1)',
          background: selected ? 'var(--dsw-alias-bg-layer-2)' : 'transparent',
        }
      },
      itemMain: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0, flex: '1 1 auto' },
      itemTitle: { fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      itemMeta: {
        color: 'var(--dsw-alias-label-secondary)', fontSize: '12px',
        overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
      },
    }

    function formatDate(value) {
      if (typeof value !== 'number') return ''
      const date = new Date(value)
      const pad = (n) => String(n).padStart(2, '0')
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
    }

    function SettingsPanel(props) {
      const t = props.t
      const [status, setStatus] = React.useState('loading')
      const [sessions, setSessions] = React.useState([])
      const [error, setError] = React.useState('')
      const [selected, setSelected] = React.useState(() => new Set())
      const [busy, setBusy] = React.useState(false)
      const inputRef = React.useRef(null)

      const load = React.useCallback(async () => {
        setStatus('loading')
        try {
          const response = await fetch('api/memory-transfer.list')
          const value = await response.json()
          if (!response.ok || value?.ok !== true) throw new Error(value?.error ?? `HTTP ${response.status}`)
          setSessions(value.sessions ?? [])
          setStatus('ready')
        } catch (fetchError) {
          setError(fetchError instanceof Error ? fetchError.message : String(fetchError))
          setStatus('error')
        }
      }, [])

      React.useEffect(() => { void load() }, [load])

      const toggle = React.useCallback((id) => {
        setSelected((previous) => {
          const next = new Set(previous)
          if (next.has(id)) next.delete(id)
          else next.add(id)
          return next
        })
      }, [])

      const allSelected = sessions.length > 0 && selected.size === sessions.length

      const toggleAll = React.useCallback(() => {
        setSelected(allSelected ? new Set() : new Set(sessions.map((session) => session.id)))
      }, [allSelected, sessions])

      const exportSelected = React.useCallback(async () => {
        const ids = [...selected]
        if (ids.length === 0 || busy) return
        setBusy(true)
        try {
          const query = new URLSearchParams({ sessionIds: ids.join(','), includeDescendants: 'true' })
          const route = `api/memory-transfer.export?${query.toString()}`
          await preflight(route)
          const name = ids.length === 1 ? safeId(ids[0]) : `${ids.length}-sessions`
          handToBrowser(route, `dsh-memory-${name}.zip`)
          pushFeedback('success', t('export.started'))
        } catch (exportError) {
          pushFeedback('error', `${t('export.failed')}: ${exportError instanceof Error ? exportError.message : String(exportError)}`)
        } finally {
          setBusy(false)
        }
      }, [busy, selected, t])

      const importArchive = React.useCallback((event) => {
        const file = event.target.files?.[0]
        event.target.value = ''
        if (!file || busy) return
        setBusy(true)
        void (async () => {
          try {
            const response = await fetch('api/memory-transfer.import', {
              method: 'POST',
              headers: { 'content-type': 'application/zip' },
              body: file,
            })
            const value = await response.json().catch(() => null)
            if (!response.ok || value === null) throw new Error(value?.error ?? `HTTP ${response.status}`)
            if (value.imported.length === 0) pushFeedback('warn', t('import.empty'))
            else pushFeedback('success', t('import.ok').replace('{n}', String(value.imported.length)))
          } catch (importError) {
            pushFeedback('error', `${t('import.failed')}: ${importError instanceof Error ? importError.message : String(importError)}`)
          } finally {
            setBusy(false)
          }
        })()
      }, [busy, t])

      function renderRow(session) {
        const isSelected = selected.has(session.id)
        const title = session.title || t('panel.untitled')
        const meta = `${session.cwd ?? '—'} · ${formatDate(session.createdAt)}`
        const main = h('span', { style: panelStyles.itemMain },
          h('span', { style: panelStyles.itemTitle }, title),
          h('span', { style: panelStyles.itemMeta }, meta))
        return h('label', { key: session.id, style: panelStyles.item(isSelected) },
          h('input', { type: 'checkbox', checked: isSelected, onChange: () => toggle(session.id) }),
          main)
      }

      function renderBody() {
        if (status === 'loading') return h('p', { style: panelStyles.hint }, t('panel.loading'))
        if (status === 'error') return h('p', { style: panelStyles.errorHint }, `${t('panel.failed')}: ${error}`)
        if (sessions.length === 0) return h('p', { style: panelStyles.hint }, t('panel.empty'))
        return [
          h('div', { key: 'toolbar', style: panelStyles.row },
            h('button', { type: 'button', style: panelStyles.secondaryButton(false), onClick: toggleAll },
              allSelected ? t('panel.clearSelection') : t('panel.selectAll')),
            h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } },
              t('panel.selected').replace('{n}', String(selected.size)))),
          h('div', { key: 'list', style: panelStyles.list }, sessions.map(renderRow)),
        ]
      }

      const exportDisabled = busy || selected.size === 0
      const selectedLabel = `${t('panel.exportSelected')}${selected.size > 0 ? ` (${selected.size})` : ''}`

      return h('div', { style: panelStyles.section },
        h('p', { style: panelStyles.hint }, t('panel.intro')),
        renderBody(),
        h('div', { style: panelStyles.row },
          h('button', {
            type: 'button',
            style: panelStyles.primaryButton(exportDisabled),
            disabled: exportDisabled,
            onClick: exportSelected,
          }, h(ExportGlyph), selectedLabel),
          h('button', {
            type: 'button',
            style: panelStyles.secondaryButton(busy),
            disabled: busy,
            onClick: () => { if (!busy) inputRef.current?.click() },
          }, h(ImportGlyph), t('panel.import')),
          h('input', {
            ref: inputRef,
            type: 'file',
            accept: '.zip,application/zip',
            onChange: importArchive,
            style: { display: 'none' },
            tabIndex: -1,
            'aria-hidden': true,
          })))
    }

    // -----------------------------------------------------------------------
    // Feedback overlay
    // -----------------------------------------------------------------------
    function FeedbackOverlay() {
      const feedback = useFeedback()
      if (!feedback) return null
      const color = feedback.kind === 'error'
        ? 'var(--dsw-alias-state-error-primary)'
        : feedback.kind === 'warn'
          ? 'var(--dsw-alias-state-warn-primary)'
          : 'var(--dsw-alias-state-success-primary)'
      return h('div', {
        role: 'status',
        style: {
          position: 'fixed', right: '20px', bottom: '20px', zIndex: 60,
          maxWidth: '420px', display: 'flex', alignItems: 'flex-start', gap: '10px',
          padding: '12px 14px', borderRadius: '10px',
          border: `1px solid ${color}`,
          background: 'var(--dsw-alias-bg-overlay)',
          color: 'var(--dsw-alias-label-primary)',
          boxShadow: '0 8px 24px rgba(0, 0, 0, 0.18)',
          fontSize: '13px', lineHeight: 1.5,
        },
      },
      h('span', { style: { width: '8px', height: '8px', marginTop: '5px', borderRadius: '50%', background: color, flex: '0 0 auto' } }),
      h('span', null, feedback.text))
    }

    const EN = {
      'export.title': 'Export this conversation',
      'export.started': 'Export started — the archive is downloading.',
      'export.failed': 'Export failed',
      'import.title': 'Import conversations',
      'import.ok': 'Imported {n} conversation(s). Restart DeepSeek Harness to see them.',
      'import.empty': 'No conversations found in this archive',
      'import.failed': 'Import failed',
      'panel.title': 'Conversation transfer',
      'panel.intro': 'Select conversations below and export them as one archive. After importing on another computer, restart DeepSeek Harness so the conversations appear in the sidebar.',
      'panel.loading': 'Loading conversations…',
      'panel.empty': 'No conversations yet.',
      'panel.failed': 'Could not load conversations',
      'panel.selectAll': 'Select all',
      'panel.clearSelection': 'Clear selection',
      'panel.selected': '{n} selected',
      'panel.exportSelected': 'Export selected',
      'panel.import': 'Import archive',
      'panel.untitled': '(untitled)',
    }

    const ZH = {
      'export.title': '导出此对话',
      'export.started': '已开始导出，压缩包正在下载。',
      'export.failed': '导出失败',
      'import.title': '导入对话包',
      'import.ok': '已导入 {n} 个对话，重启 DeepSeek Harness 后可见。',
      'import.empty': '压缩包里没有找到对话',
      'import.failed': '导入失败',
      'panel.title': '对话迁移',
      'panel.intro': '在下面勾选对话并导出成一个压缩包；换电脑导入后需要重启 DeepSeek Harness，对话才会出现在侧边栏。',
      'panel.loading': '正在读取对话列表…',
      'panel.empty': '还没有任何对话。',
      'panel.failed': '读取对话列表失败',
      'panel.selectAll': '全选',
      'panel.clearSelection': '清空选择',
      'panel.selected': '已选 {n} 个',
      'panel.exportSelected': '导出所选',
      'panel.import': '导入压缩包',
      'panel.untitled': '（无标题）',
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register('memory-transfer', 'en', EN), 'memory-transfer: English texts')
        ctx.effect(() => ctx.locale.register('memory-transfer', 'zh', ZH), 'memory-transfer: Chinese texts')

        const t = ctx.locale.bind('memory-transfer')

        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'memory-transfer',
          order: 25,
          label: () => t('panel.title'),
          locale: 'memory-transfer',
        }, SettingsPanel))

        ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
          name: 'sidebar.footer.action',
          id: 'memory-transfer-import',
          order: 50,
          label: () => t('import.title'),
          locale: 'memory-transfer',
        }, ImportAction))

        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'memory-transfer-feedback',
        }, FeedbackOverlay))
      },
    }
  },
})
