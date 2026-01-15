import { useState, useEffect } from 'react'



interface RealTrade {
    id: string
    tokenId: string
    side: string
    requestedPrice: number
    executedPrice: number | null
    requestedAmount: number
    executedAmount: number | null
    shares: number | null
    orderId: string | null
    txHash: string | null
    status: string
    createdAt: string
    filledAt: string | null
    entryPrice: number | null
    exitPrice: number | null
    exitReason: string | null
    realizedPnl: number | null
    realizedPct: number | null
    exitTradeId: string | null
    partialExitDone: boolean        // Added to support Riding status
    // Live P&L fields (calculated by API for open trades)
    currentPrice?: number
    unrealizedPnl?: number
    unrealizedPct?: number
    market?: {
        title: string
        outcome: string
        copierName: string
        currentPrice: number
    }
}

async function fetchRealTrades(status?: string): Promise<RealTrade[]> {
    const url = status
        ? `/api/real-trades?status=${status}`
        : '/api/real-trades'
    const res = await fetch(url)
    if (!res.ok) throw new Error('Failed to fetch real trades')
    return res.json()
}

export function RealTradesTab() {
    const [trades, setTrades] = useState<RealTrade[]>([])
    const [filter, setFilter] = useState<'OPEN' | 'CLOSED' | 'ALL'>('ALL')
    const [loading, setLoading] = useState(true)

    useEffect(() => {
        const load = async () => {
            try {
                const data = await fetchRealTrades()
                setTrades(data)
            } catch (error) {
                console.error('Failed to load real trades:', error)
            } finally {
                setLoading(false)
            }
        }

        load()
        const interval = setInterval(load, 5000)
        return () => clearInterval(interval)
    }, [])

    // Group trades: only show BUY trades (positions), link SELL as exit info
    const buyTrades = trades.filter(t => t.side === 'BUY')

    // Apply filter
    const filteredTrades = buyTrades.filter(t => {
        if (filter === 'ALL') return true
        if (filter === 'OPEN') return !t.exitPrice && t.status === 'FILLED'
        if (filter === 'CLOSED') return t.exitPrice || t.status === 'CLOSED'
        return true
    })

    const openCount = buyTrades.filter(t => !t.exitPrice && t.status === 'FILLED').length
    const closedCount = buyTrades.filter(t => t.exitPrice || t.status === 'CLOSED').length

    const formatPrice = (price: number | null) => price ? `${(price * 100).toFixed(1)}¢` : '-'

    // Format P&L
    const formatPnl = (pnl: number | null, pct: number | null) => {
        if (pnl === null) return '-'
        const sign = pnl >= 0 ? '+' : ''
        return `${sign}$${pnl.toFixed(2)} (${sign}${(pct || 0).toFixed(1)}%)`
    }

    // Format amount
    const formatAmount = (amount: number) => {
        return `$${amount.toFixed(2)}`
    }

    // Format shares
    const formatShares = (shares: number | null) => {
        return shares ? shares.toFixed(2) : '-'
    }

    const formatTime = (dateStr: string) => {
        const date = new Date(dateStr)
        return date.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })
    }

    if (loading) {
        return <div className="loading">Loading trades...</div>
    }

    return (
        <>
            <div className="tab-toggles">
                <button
                    className={`toggle-btn ${filter === 'ALL' ? 'active' : ''}`}
                    onClick={() => setFilter('ALL')}
                >
                    All ({buyTrades.length})
                </button>
                <button
                    className={`toggle-btn ${filter === 'OPEN' ? 'active' : ''}`}
                    onClick={() => setFilter('OPEN')}
                >
                    Open ({openCount})
                </button>
                <button
                    className={`toggle-btn ${filter === 'CLOSED' ? 'active' : ''}`}
                    onClick={() => setFilter('CLOSED')}
                >
                    Closed ({closedCount})
                </button>
            </div>

            {filteredTrades.length === 0 ? (
                <div className="empty-state">No trades yet. Waiting for whale signals...</div>
            ) : (
                <div className="table-container">
                    <table>
                        <thead>
                            <tr>
                                <th>Market</th>
                                <th>Entry</th>
                                <th>Amount</th>
                                <th>Shares</th>
                                <th>Exit</th>
                                <th>Status</th>
                                <th>P&L</th>
                            </tr>
                        </thead>
                        <tbody>
                            {filteredTrades.map(trade => {
                                const isClosed = trade.exitPrice || trade.status === 'CLOSED'
                                return (
                                    <tr key={trade.id}>
                                        <td>
                                            <div className="market-title">
                                                <span className="market-name" title={trade.market?.title}>
                                                    {trade.market?.title?.slice(0, 35) || 'Unknown'}
                                                    {(trade.market?.title?.length || 0) > 35 ? '...' : ''}
                                                </span>
                                                <div style={{ fontSize: '0.7em', color: 'var(--text-secondary)' }}>
                                                    {trade.market?.outcome || '-'}
                                                </div>
                                            </div>
                                        </td>
                                        <td>
                                            {formatPrice(trade.executedPrice || trade.requestedPrice)}
                                            <div style={{ fontSize: '0.7em', color: 'var(--text-secondary)' }}>
                                                {formatTime(trade.createdAt)}
                                            </div>
                                        </td>
                                        <td>{formatAmount(trade.executedAmount || trade.requestedAmount)}</td>
                                        <td>{formatShares(trade.shares)}</td>
                                        <td>
                                            {trade.exitPrice ? (
                                                <>
                                                    {formatPrice(trade.exitPrice)}
                                                    <div style={{ fontSize: '0.7em', color: 'var(--text-secondary)' }}>
                                                        {trade.exitReason || '-'}
                                                    </div>
                                                </>
                                            ) : (
                                                <span style={{ color: 'var(--text-secondary)' }}>-</span>
                                            )}
                                        </td>
                                        <td>
                                            {isClosed ? (
                                                <span className="status-badge closed">CLOSED</span>
                                            ) : trade.partialExitDone ? (
                                                <span className="status-badge riding">RIDING</span>
                                            ) : (
                                                <span className="status-badge filled">OPEN</span>
                                            )}
                                        </td>
                                        <td>
                                            {trade.realizedPnl !== null ? (
                                                <span className={`pnl ${trade.realizedPnl >= 0 ? 'positive' : 'negative'}`}>
                                                    {formatPnl(trade.realizedPnl, trade.realizedPct)}
                                                </span>
                                            ) : trade.unrealizedPnl !== undefined ? (
                                                <>
                                                    <span className={`pnl ${trade.unrealizedPnl >= 0 ? 'positive' : 'negative'}`}>
                                                        {formatPnl(trade.unrealizedPnl, trade.unrealizedPct || 0)}
                                                    </span>
                                                    {trade.currentPrice && (
                                                        <div style={{ fontSize: '0.7em', color: 'var(--text-secondary)' }}>
                                                            Now: {formatPrice(trade.currentPrice)}
                                                        </div>
                                                    )}
                                                </>
                                            ) : (
                                                <span className="pnl" style={{ color: 'var(--text-secondary)' }}>
                                                    -
                                                </span>
                                            )}
                                        </td>
                                    </tr>
                                )
                            })}
                        </tbody>
                    </table>
                </div>
            )}

            <style>{`
                .status-badge {
                    padding: 2px 8px;
                    border-radius: 4px;
                    font-size: 0.75rem;
                    font-weight: 600;
                    text-transform: uppercase;
                }
                .status-badge.filled {
                    background: var(--accent-green);
                    color: var(--bg-primary);
                }
                .status-badge.pending {
                    background: var(--accent-yellow);
                    color: var(--bg-primary);
                }
                .status-badge.failed {
                    background: var(--accent-red);
                    color: white;
                }
                .status-badge.closed {
                    background: var(--text-secondary);
                    color: var(--bg-primary);
                }
                .status-badge.riding {
                    background: var(--accent-blue);
                    color: white;
                    animation: pulse 2s infinite;
                }
                @keyframes pulse {
                    0% { opacity: 1; }
                    50% { opacity: 0.7; }
                    100% { opacity: 1; }
                }
            `}</style>
        </>
    )
}
