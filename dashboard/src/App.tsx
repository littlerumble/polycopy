import { useState, useEffect } from 'react'
import './App.css'
import { RealTradesTab } from './components/RealTradesTab'
import { MarketsTab } from './components/MarketsTab'
import { StatsBar } from './components/StatsBar'
import { ActivityLog } from './components/ActivityLog'

interface Mode {
  isLive: boolean
  mode: 'LIVE' | 'PAPER'
}

type TabType = 'trades' | 'markets' | 'activity'

function App() {
  const [mode, setMode] = useState<Mode | null>(null)
  const [activeTab, setActiveTab] = useState<TabType>('trades')

  useEffect(() => {
    const fetchMode = async () => {
      try {
        const res = await fetch('/api/mode')
        if (res.ok) {
          setMode(await res.json())
        }
      } catch (error) {
        console.error('Failed to fetch mode:', error)
      }
    }
    fetchMode()
  }, [])

  return (
    <div className="app">
      <header className="header">
        <h1>🦈 Sharkbot Copy Trader</h1>
        <div className="header-meta">
          <p className="whale-address">Tracking: 0x2005...75ea</p>
          {mode && (
            <span className={`mode-badge ${mode.isLive ? 'live' : 'paper'}`}>
              {mode.isLive ? '🟢 LIVE TRADING' : '🟡 PAPER MODE'}
            </span>
          )}
        </div>
      </header>

      <StatsBar />

      {/* Tab Navigation */}
      <nav className="tabs">
        <button
          className={`tab ${activeTab === 'trades' ? 'active' : ''}`}
          onClick={() => setActiveTab('trades')}
        >
          📊 Trades
        </button>
        <button
          className={`tab ${activeTab === 'markets' ? 'active' : ''}`}
          onClick={() => setActiveTab('markets')}
        >
          🎯 Tracked Markets
        </button>
        <button
          className={`tab ${activeTab === 'activity' ? 'active' : ''}`}
          onClick={() => setActiveTab('activity')}
        >
          📋 Activity
        </button>
      </nav>

      <main className="content">
        {activeTab === 'trades' && <RealTradesTab />}
        {activeTab === 'markets' && <MarketsTab />}
        {activeTab === 'activity' && <ActivityLog />}
      </main>
    </div>
  )
}

export default App
