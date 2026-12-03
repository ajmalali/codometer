import { useStore } from './store.js'
import type { Alert } from '../../src/analytics/analytics.js'

/**
 * Alerts HUD (§9): every row is a decision — interrupt the agent (thrash),
 * review a file first (edited-unread), stop a run that is going in circles
 * (repeat-failed-edit, flip-flop, reread, abandoned), find out what else touched the repo
 * (unattributed), or brace for a big review (blast radius). Pure replay:
 * scrubbing shows exactly the alerts that existed at t.
 */

const KIND_LABEL: Record<Alert['kind'], string> = {
  thrash: 'thrash',
  'repeat-failed-edit': 'repeat failed edit',
  'flip-flop': 'flip-flop',
  reread: 'reread',
  abandoned: 'abandoned',
  'test-removed': 'test removed',
  'test-skipped': 'test skipped',
  'assertion-weakened': 'assertion weakened',
  'edited-unread': 'edited unread',
  unattributed: 'unattributed',
  'blast-radius': 'blast radius',
}

export function Alerts() {
  const analytics = useStore((s) => s.analytics)
  if (!analytics || analytics.alerts.length === 0) return null
  const alerts = analytics.alerts
  const critical = alerts.filter((a) => a.severity === 'critical').length
  const rows = alerts.slice(-8).reverse()
  return (
    <div className="alerts">
      <div className="alerts-head">
        <span className={critical > 0 ? 'sev-critical' : 'sev-warn'}>
          ⚠ {alerts.length} alert{alerts.length === 1 ? '' : 's'}
        </span>
        {critical > 0 && <span className="dim">{critical} critical</span>}
      </div>
      {rows.map((a) => (
        <div
          key={a.id}
          className={`arow ${a.path ? 'clickable' : ''}`}
          onClick={() => a.path && useStore.getState().select(a.path)}
          title={a.message}
        >
          <span className={`sev-dot sev-${a.severity}`} />
          <span className="dim">{new Date(a.ts).toLocaleTimeString()}</span>
          <span className={`akind sev-${a.severity}`}>{KIND_LABEL[a.kind]}</span>
          <span className="amsg">{a.message}</span>
        </div>
      ))}
    </div>
  )
}
