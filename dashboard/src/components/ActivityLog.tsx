import { useState, useEffect } from 'react'



interface TradeLogEntry {
    id: string
    timestamp: string
    marketId?: string
    title?: string
    outcome?: string
    marketType?: string
    whale?: string
    whalePrice?: number
    whaleSize?: number
    currentPrice?: number
    spreadPct?: number
    slippagePct?: number
    decision: 'ENTER' | 'REJECT' | 'EXIT'
    reason: string
    sizeUsd?: number
    positionId?: string
    ruleResults?: string
    pnlUsd?: number
    pnlPct?: number
}

export function ActivityLog() {
    const [logs, setLogs] = useState<TradeLogEntry[]>([])
    const [loading, setLoading] = useState(true)
    const [filter, setFilter] = useState<string>('all')
    const [expandedId, setExpandedId] = useState<string | null>(null)

    const fetchLogs = async () => {
        try {
            const params = filter !== 'all' ? `?decision=${filter}` : ''
            const res = await fetch(`/api/logs${params}`)
            if (res.ok) {
                const data = await res.json()
                setLogs(data)
            }
        } catch (err) {
            console.error('Failed to fetch logs:', err)
        } finally {
            setLoading(false)
        }
    }

    useEffect(() => {
        fetchLogs()
        const interval = setInterval(fetchLogs, 5000) // Refresh every 5s
        return () => clearInterval(interval)
    }, [filter])

    const getDecisionBadge = (decision: string) => {
        switch (decision) {
            case 'ENTER':
                return <span className="badge badge-enter">ENTER</span>
            case 'REJECT':
                return <span className="badge badge-reject">REJECT</span>
            case 'EXIT':
                return <span className="badge badge-exit">EXIT</span>
            default:
                return <span className="badge">{decision}</span>
        }
    }

    const formatTime = (timestamp: string) => {
        const date = new Date(timestamp)
        return date.toLocaleTimeString('en-US', {
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit'
        })
    }

    const formatPnl = (pnl?: number) => {
        if (pnl === undefined || pnl === null) return ''
        const sign = pnl >= 0 ? '+' : ''
        const className = pnl >= 0 ? 'pnl-positive' : 'pnl-negative'
        return <span className={className}>{sign}${pnl.toFixed(2)}</span>
    }

    if (loading) {
        return <div className="activity-log loading">Loading activity logs...</div>
    }

    return (
        <div className="activity-log">
            <div className="log-header">
                <h3>📋 Activity Log</h3>
                <div className="log-filters">
                    <button
                        className={`filter-btn ${filter === 'all' ? 'active' : ''}`}
                        onClick={() => setFilter('all')}
                    >
                        All
                    </button>
                    <button
                        className={`filter-btn ${filter === 'ENTER' ? 'active' : ''}`}
                        onClick={() => setFilter('ENTER')}
                    >
                        Entries
                    </button>
                    <button
                        className={`filter-btn ${filter === 'REJECT' ? 'active' : ''}`}
                        onClick={() => setFilter('REJECT')}
                    >
                        Rejects
                    </button>
                    <button
                        className={`filter-btn ${filter === 'EXIT' ? 'active' : ''}`}
                        onClick={() => setFilter('EXIT')}
                    >
                        Exits
                    </button>
                </div>
            </div>

            {logs.length === 0 ? (
                <div className="log-empty">No activity logs yet. Logs will appear after trade decisions.</div>
            ) : (
                <div className="log-list">
                    {logs.map((log) => (
                        <div
                            key={log.id}
                            className={`log-entry ${log.decision.toLowerCase()}`}
                            onClick={() => setExpandedId(expandedId === log.id ? null : log.id)}
                        >
                            <div className="log-main">
                                <span className="log-time">{formatTime(log.timestamp)}</span>
                                {getDecisionBadge(log.decision)}
                                <span className="log-title">{log.title?.slice(0, 40) || 'Unknown'}...</span>
                                <span className="log-outcome">{log.outcome}</span>
                                {log.decision === 'EXIT' && formatPnl(log.pnlUsd)}
                            </div>

                            <div className="log-reason">{log.reason}</div>

                            {expandedId === log.id && (
                                <div className="log-details">
                                    <div className="detail-row">
                                        <span>Whale:</span>
                                        <span>{log.whale || 'Unknown'} @ {log.whalePrice ? `${(log.whalePrice * 100).toFixed(1)}%` : '-'}</span>
                                    </div>
                                    <div className="detail-row">
                                        <span>Current Price:</span>
                                        <span>{log.currentPrice ? `${(log.currentPrice * 100).toFixed(1)}%` : '-'}</span>
                                    </div>
                                    {log.slippagePct !== undefined && (
                                        <div className="detail-row">
                                            <span>Slippage:</span>
                                            <span>{log.slippagePct.toFixed(1)}%</span>
                                        </div>
                                    )}
                                    {log.spreadPct !== undefined && (
                                        <div className="detail-row">
                                            <span>Spread:</span>
                                            <span>{log.spreadPct.toFixed(1)}%</span>
                                        </div>
                                    )}
                                    {log.ruleResults && (
                                        <div className="detail-row rule-results">
                                            <span>Rule Results:</span>
                                            <pre>{JSON.stringify(JSON.parse(log.ruleResults), null, 2)}</pre>
                                        </div>
                                    )}
                                </div>
                            )}
                        </div>
                    ))}
                </div>
            )}
        </div>
    )
}
