import { useEffect, useMemo, useState } from 'react'
import { ArrowLeft, RefreshCw, Search, Shield, UserRound, Users, Clock3, Building2, LockKeyhole, UnlockKeyhole, KeyRound, LogOut, UserCheck, UserX, History, AlertTriangle, ChevronLeft, ChevronRight, X } from 'lucide-react'
import { developerApi } from './api'

type UserRow = {
  id: number
  username: string
  role: 'admin' | 'terminal' | string
  company_id: number
  company_name: string
  is_active: boolean
  status: string
  created_at: string | null
  last_login_at: string | null
  last_activity_at: string | null
  locked_until: string | null
  force_password_reset: boolean
  failed_login_attempts: number
  login_state: 'known' | 'never' | 'unknown'
}
type CompanyOption = { company_id: number; name: string }
type ActionKind = 'deactivate' | 'reactivate' | 'lock' | 'unlock' | 'reset' | 'revoke'

const dateTime = (value?: string | null) => value ? new Date(value).toLocaleString() : '—'
const dateOnly = (value?: string | null) => value ? new Date(value).toLocaleDateString() : '—'

function UserStatus({ status }: { status: string }) {
  const kind = status === 'Active' ? 'active' : status === 'Locked' ? 'locked' : status === 'Deactivated' ? 'off' : 'warning'
  return <span className={`dev-account-status ${kind}`}>{status}</span>
}

export default function DeveloperUsersCenter({ onBack, onLogout }: { onBack: () => void; onLogout: () => void }) {
  const [rows, setRows] = useState<UserRow[]>([])
  const [companies, setCompanies] = useState<CompanyOption[]>([])
  const [total, setTotal] = useState(0)
  const [pages, setPages] = useState(1)
  const [page, setPage] = useState(1)
  const [search, setSearch] = useState('')
  const [companyId, setCompanyId] = useState('all')
  const [role, setRole] = useState('all')
  const [status, setStatus] = useState('all')
  const [sort, setSort] = useState('created_desc')
  const [loading, setLoading] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [profile, setProfile] = useState<any>(null)
  const [profileLoading, setProfileLoading] = useState(false)
  const [action, setAction] = useState<{ kind: ActionKind; user: UserRow } | null>(null)
  const [reason, setReason] = useState('')
  const [lockDuration, setLockDuration] = useState('30')
  const [customLockDuration, setCustomLockDuration] = useState('120')
  const [saving, setSaving] = useState(false)

  async function loadUsers(showRefresh = false) {
    if (showRefresh) setRefreshing(true)
    else setLoading(true)
    setError('')
    try {
      const result = await developerApi.users({
        search: search.trim() || undefined,
        company_id: companyId === 'all' ? undefined : Number(companyId),
        role, status, sort, page, page_size: 20,
      })
      setRows(result.users || [])
      setTotal(result.total || 0)
      setPages(result.pages || 1)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load user accounts.')
    } finally {
      setLoading(false)
      setRefreshing(false)
    }
  }

  useEffect(() => {
    let active = true
    developerApi.companyList({ page: 1, page_size: 100, sort: 'name_asc' })
      .then(result => {
        if (active) setCompanies((result.companies || []).map((item: any) => ({
          company_id: item.company_id, name: item.name,
        })))
      })
      .catch(() => {
        if (active) setCompanies([])
      })
    return () => { active = false }
  }, [])

  useEffect(() => { loadUsers() }, [search, companyId, role, status, sort, page])

  async function openProfile(user: UserRow) {
    setProfileLoading(true)
    setProfile(null)
    setError('')
    try {
      setProfile(await developerApi.userProfile(user.id))
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load account profile.')
    } finally {
      setProfileLoading(false)
    }
  }

  function startAction(kind: ActionKind, user: UserRow) {
    setReason('')
    setLockDuration('30')
    setCustomLockDuration('120')
    setAction({ kind, user })
  }

  async function performAction() {
    if (!action) return
    const { kind, user } = action
    const detail = reason.trim()
    if (kind === 'lock' && detail.length < 3) {
      setError('Enter a lock reason (at least 3 characters).')
      return
    }
    if (kind !== 'lock' && detail.length > 1000) {
      setError('Reason must be 1,000 characters or fewer.')
      return
    }
    setSaving(true)
    setError('')
    try {
      let result: any
      const defaultReason = detail || undefined
      if (kind === 'deactivate') result = await developerApi.deactivateUser(user.id, defaultReason)
      else if (kind === 'reactivate') result = await developerApi.reactivateUser(user.id, defaultReason)
      else if (kind === 'unlock') result = await developerApi.unlockUser(user.id, defaultReason)
      else if (kind === 'reset') result = await developerApi.forcePasswordReset(user.id, defaultReason)
      else if (kind === 'revoke') result = await developerApi.revokeUserSessions(user.id, defaultReason)
      else {
        const duration = lockDuration === 'custom' ? Number(customLockDuration) : Number(lockDuration)
        if (!Number.isFinite(duration) || duration < 1 || duration > 525600) {
          setError('Enter a lock duration between 1 minute and 365 days.')
          setSaving(false)
          return
        }
        result = await developerApi.lockUser(user.id, { duration_minutes: duration, reason: detail })
      }
      setNotice(result?.message || 'Account action completed.')
      setAction(null)
      await loadUsers(true)
      if (profile?.user?.id === user.id) {
        const refreshed = await developerApi.userProfile(user.id)
        setProfile(refreshed)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The account action failed.')
    } finally {
      setSaving(false)
    }
  }

  const summary = useMemo(() => ({
    active: rows.filter(item => item.status === 'Active').length,
    locked: rows.filter(item => item.status === 'Locked').length,
    disabled: rows.filter(item => item.status === 'Deactivated').length,
  }), [rows])

  const actionTitle = action ? ({
    deactivate: 'Deactivate account',
    reactivate: 'Reactivate account',
    lock: 'Temporarily lock account',
    unlock: 'Unlock account',
    reset: 'Require password reset',
    revoke: 'Revoke all sessions',
  } as Record<ActionKind, string>)[action.kind] : ''

  const actionDescription = action ? ({
    deactivate: 'The user will no longer be able to sign in. Existing sessions will be revoked and all employee and attendance records will be preserved.',
    reactivate: 'The user will be allowed to sign in again. They will need to authenticate with their existing credentials.',
    lock: 'The user will be blocked from login and existing sessions will be revoked until the selected lock expiry or manual unlock.',
    unlock: 'The temporary account lock will be removed. The user must sign in again.',
    reset: 'The user will be required to change their password at the next sign-in. Existing sessions will be revoked.',
    revoke: 'All active sessions will be invalidated server-side. The user will need to sign in again.',
  } as Record<ActionKind, string>)[action.kind] : ''

  return <div className="dev-shell">
    <aside className="dev-sidebar">
      <div className="dev-brand">AttendEase<small>Developer · Platform</small></div>
      <button className="dev-nav" onClick={onBack}>▦ Overview & Companies</button>
      <button className="dev-nav active"><UserRound size={16}/> Users & Accounts</button>
      <div className="dev-sidebar-note"><Shield size={16}/> Developer-only account controls. Company Admin and Terminal users cannot access this workspace.</div>
      <div style={{ marginTop: 'auto' }}><button className="logout-btn" onClick={onLogout}>Sign out</button></div>
    </aside>

    <main className="dev-main">
      <header className="dev-top"><span>Platform / Users & Accounts</span><button className="secondary-btn" onClick={() => loadUsers(true)} disabled={loading || refreshing}><RefreshCw size={14}/> Refresh</button></header>
      <div className="dev-title">
        <div className="eyebrow">ATTENDEASE PLATFORM OPERATIONS</div>
        <h1>Users & Accounts</h1>
        <p>Manage administrator and terminal accounts across every registered company.</p>
      </div>

      {error && <div className="dev-alert">{error}<button className="text-action" onClick={() => setError('')}>Dismiss</button></div>}
      {notice && <div className="report-notice">{notice}<button className="text-action" onClick={() => setNotice('')}>×</button></div>}

      <div className="dev-kpis">
        <div className="dev-kpi"><span className="dev-kpi-icon"><Users size={19}/></span><span>Accounts on this page</span><strong>{rows.length}</strong><small>{total} matching accounts</small></div>
        <div className="dev-kpi"><span className="dev-kpi-icon"><UserCheck size={19}/></span><span>Active</span><strong>{summary.active}</strong><small>On current page</small></div>
        <div className="dev-kpi"><span className="dev-kpi-icon"><LockKeyhole size={19}/></span><span>Locked</span><strong>{summary.locked}</strong><small>On current page</small></div>
        <div className="dev-kpi"><span className="dev-kpi-icon"><UserX size={19}/></span><span>Deactivated</span><strong>{summary.disabled}</strong><small>On current page</small></div>
      </div>

      <section className="dev-panel">
        <div className="panel-heading">
          <div><h2>Platform account directory</h2><p className="dev-muted">Search by username or company. Filters and pagination are processed by the backend.</p></div>
        </div>
        <div className="dev-filter-row dev-user-filters">
          <div className="dev-user-search"><Search size={16}/><input value={search} onChange={e => { setSearch(e.target.value); setPage(1) }} placeholder="Search username or company"/></div>
          <select className="date-input" value={companyId} onChange={e => { setCompanyId(e.target.value); setPage(1) }}>
            <option value="all">All companies</option>
            {companies.map(company => <option value={company.company_id} key={company.company_id}>{company.name}</option>)}
          </select>
          <select className="date-input" value={role} onChange={e => { setRole(e.target.value); setPage(1) }}>
            <option value="all">All roles</option><option value="admin">Admin</option><option value="terminal">Terminal</option>
          </select>
          <select className="date-input" value={status} onChange={e => { setStatus(e.target.value); setPage(1) }}>
            <option value="all">All account states</option>
            <option value="active">Active</option><option value="deactivated">Deactivated</option><option value="locked">Locked</option>
            <option value="password_reset_required">Password reset required</option>
            <option value="inactive_7d">No login in 7 days</option><option value="inactive_30d">No login in 30 days</option><option value="inactive_90d">No login in 90 days</option>
            <option value="never_logged_in">Never logged in</option><option value="login_unknown">Last login unknown</option>
          </select>
          <select className="date-input" value={sort} onChange={e => { setSort(e.target.value); setPage(1) }}>
            <option value="created_desc">Newest registration</option><option value="created_asc">Oldest registration</option>
            <option value="username">Username A–Z</option><option value="last_login_desc">Most recent login</option>
            <option value="last_login_asc">Oldest login</option><option value="role">Role</option><option value="company">Company</option>
          </select>
        </div>
        <div className="dev-table">
          <table>
            <thead><tr><th>Account</th><th>Role</th><th>Company</th><th>Status</th><th>Registered</th><th>Last login</th><th>Actions</th></tr></thead>
            <tbody>
              {rows.map(user => <tr key={user.id}>
                <td><div className="dev-user-name"><strong>{user.username}</strong><small>UID {user.id}</small></div></td>
                <td><span className="dev-role-tag">{user.role === 'admin' ? 'Admin' : user.role === 'terminal' ? 'Terminal' : user.role}</span></td>
                <td>{user.company_name}<small className="dev-cell-sub">Company #{user.company_id}</small></td>
                <td><UserStatus status={user.status}/></td>
                <td>{dateOnly(user.created_at)}</td>
                <td>{user.login_state === 'never' ? 'Never' : user.login_state === 'unknown' ? 'Unknown' : dateTime(user.last_login_at)}</td>
                <td><div className="dev-actions"><button className="secondary-btn" onClick={() => openProfile(user)}>View</button><button className="small-btn" onClick={() => startAction(user.is_active ? 'deactivate' : 'reactivate', user)}>{user.is_active ? 'Deactivate' : 'Reactivate'}</button></div></td>
              </tr>)}
              {loading && <tr><td colSpan={7} className="dev-empty-cell">Loading account records…</td></tr>}
              {!loading && !rows.length && <tr><td colSpan={7} className="dev-empty-cell">No accounts match the selected search and filters.</td></tr>}
            </tbody>
          </table>
        </div>
        <div className="dev-pagination"><span>{total} accounts · Page {page} of {pages}</span><div><button className="secondary-btn" disabled={page <= 1 || loading} onClick={() => setPage(value => value - 1)}><ChevronLeft size={15}/> Previous</button><button className="secondary-btn" disabled={page >= pages || loading} onClick={() => setPage(value => value + 1)}>Next <ChevronRight size={15}/></button></div></div>
      </section>
      <div className="dev-footer">AttendEase · Developer · Platform user management</div>
    </main>

    {(profileLoading || profile) && <div className="dev-modal-backdrop" role="presentation" onClick={() => !profileLoading && setProfile(null)}>
      <section className="dev-modal dev-user-profile-modal" role="dialog" aria-modal="true" aria-label="User account profile" onClick={event => event.stopPropagation()}>
        <header className="dev-modal-heading"><div><div className="eyebrow">ACCOUNT PROFILE</div><h2>{profileLoading ? 'Loading account…' : profile.user.username}</h2><p>{profileLoading ? 'Fetching security and activity information' : `${profile.user.role} · ${profile.user.company_name} · Account #${profile.user.id}`}</p></div><button className="dev-modal-close" onClick={() => setProfile(null)} aria-label="Close profile"><X size={18}/></button></header>
        {profileLoading ? <div className="dev-profile-loading">Loading account details…</div> : <div className="dev-user-profile-content">
          <div className="dev-profile-status-row"><UserStatus status={profile.user.status}/><span>Created {dateTime(profile.user.created_at)}</span><span>Last login {dateTime(profile.user.last_login_at)}</span></div>
          <div className="dev-user-profile-grid">
            <article className="dev-profile-card"><h3><UserRound size={16}/> Account</h3><dl><dt>Username</dt><dd>{profile.user.username}</dd><dt>Role</dt><dd>{profile.user.role}</dd><dt>Company</dt><dd>{profile.user.company_name} · #{profile.user.company_id}</dd><dt>Last activity</dt><dd>{dateTime(profile.user.last_activity_at)}</dd></dl></article>
            <article className="dev-profile-card"><h3><Shield size={16}/> Security</h3><dl><dt>Failed login attempts</dt><dd>{profile.security.failed_login_attempts}</dd><dt>Locked until</dt><dd>{dateTime(profile.security.locked_until)}</dd><dt>Lock reason</dt><dd>{profile.security.lock_reason || '—'}</dd><dt>Password reset required</dt><dd>{profile.security.force_password_reset ? 'Yes' : 'No'}</dd><dt>Active sessions</dt><dd>{profile.security.active_sessions}</dd><dt>Login history since</dt><dd>{dateTime(profile.security.login_tracking_started_at)}</dd></dl></article>
          </div>
          <div className="dev-user-action-bar">
            {!profile.user.is_active ? <button className="secondary-btn" onClick={() => startAction('reactivate', rows.find(row => row.id === profile.user.id) || profile.user)}><UserCheck size={15}/> Reactivate</button> : <button className="secondary-btn danger-outline" onClick={() => startAction('deactivate', rows.find(row => row.id === profile.user.id) || profile.user)}><UserX size={15}/> Deactivate</button>}
            {profile.security.is_locked ? <button className="secondary-btn" onClick={() => startAction('unlock', rows.find(row => row.id === profile.user.id) || profile.user)}><UnlockKeyhole size={15}/> Unlock</button> : <button className="secondary-btn" onClick={() => startAction('lock', rows.find(row => row.id === profile.user.id) || profile.user)}><LockKeyhole size={15}/> Lock account</button>}
            <button className="secondary-btn" onClick={() => startAction('reset', rows.find(row => row.id === profile.user.id) || profile.user)}><KeyRound size={15}/> Force password reset</button>
            <button className="secondary-btn" onClick={() => startAction('revoke', rows.find(row => row.id === profile.user.id) || profile.user)}><LogOut size={15}/> Revoke all sessions</button>
          </div>
          <section className="dev-profile-section"><h3><Clock3 size={16}/> Sessions</h3>
            {profile.sessions?.length ? <div className="dev-profile-list">{profile.sessions.map((session: any) => <article key={session.session_id}><div><strong>{session.status} session</strong><small>Session reference {session.session_id.slice(0, 12)}… · {session.ip_address || 'IP unavailable'}</small></div><span>Started {dateTime(session.created_at)}<br/>Expires {dateTime(session.expires_at)}</span></article>)}</div> : <p className="dev-muted">No session records are available.</p>}
          </section>
          <section className="dev-profile-section"><h3><History size={16}/> Recent account activity</h3>
            {profile.events?.length ? <div className="dev-profile-list">{profile.events.map((event: any) => <article key={event.id}><div><strong>{event.event_type.replaceAll('.', ' ').replaceAll('_', ' ')}</strong><small>{event.actor || 'System'} · {event.result}{event.ip_address ? ` · ${event.ip_address}` : ''}</small>{event.reason && <p>{event.reason}</p>}</div><span>{dateTime(event.created_at)}</span></article>)}</div> : <p className="dev-muted">No login or account activity has been recorded yet. New events will appear here.</p>}
          </section>
        </div>}
      </section>
    </div>}

    {action && <div className="dev-modal-backdrop" role="presentation" onClick={() => !saving && setAction(null)}>
      <section className="dev-modal dev-action-modal" role="dialog" aria-modal="true" aria-label={actionTitle} onClick={event => event.stopPropagation()}>
        <header className="dev-modal-heading"><div><div className="eyebrow">CONFIRM ACCOUNT ACTION</div><h2>{actionTitle}</h2><p>{action.user.username} · {action.user.role} · {action.user.company_name}</p></div><button className="dev-modal-close" onClick={() => !saving && setAction(null)} aria-label="Close"><X size={18}/></button></header>
        <div className="dev-modal-body"><div className="dev-action-warning"><AlertTriangle size={18}/><p>{actionDescription} Account records will not be deleted.</p></div>
          {action.kind === 'lock' && <label className="dev-modal-label">Lock duration<select className="date-input" value={lockDuration} onChange={event => setLockDuration(event.target.value)}><option value="15">15 minutes</option><option value="30">30 minutes</option><option value="60">1 hour</option><option value="1440">24 hours</option><option value="custom">Custom</option></select></label>}
          {action.kind === 'lock' && lockDuration === 'custom' && <label className="dev-modal-label">Custom duration in minutes<input className="date-input" type="number" min="1" max="525600" value={customLockDuration} onChange={event => setCustomLockDuration(event.target.value)}/></label>}
          <label className="dev-modal-label">Reason {action.kind === 'lock' ? '(required)' : '(optional)'}<textarea rows={3} value={reason} onChange={event => setReason(event.target.value)} maxLength={1000} placeholder={action.kind === 'lock' ? 'Enter why this account is being locked' : 'Add a note for the audit history'}/></label>
        </div>
        <footer className="dev-modal-footer"><button className="secondary-btn" disabled={saving} onClick={() => setAction(null)}>Cancel</button><button className="primary-btn danger-btn" disabled={saving || (action.kind === 'lock' && reason.trim().length < 3)} onClick={performAction}>{saving ? 'Applying…' : 'Confirm action'}</button></footer>
      </section>
    </div>}
  </div>
}
