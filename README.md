# Polycopy - Polymarket Copy Trading Bot

A copy trading bot for Polymarket that tracks whale traders and mirrors their trades.

## Features

- **Whale Tracking**: Monitor and copy trades from specified whale addresses
- **Paper Trading**: Test strategies with simulated trades
- **Real Trading**: Execute real trades on Polymarket
- **Exit Management**: Automated take-profit, stop-loss, and trailing stops
- **Dashboard**: React-based UI for monitoring trades and performance

## Setup

1. **Install dependencies**:
   ```bash
   npm install
   cd dashboard && npm install && cd ..
   ```

2. **Configure environment**:
   ```bash
   cp .env.example .env
   # Edit .env with your settings
   ```

3. **Setup database**:
   ```bash
   npm run prisma:push
   ```

4. **Build**:
   ```bash
   npm run build
   ```

## Running

**Development**:
```bash
npm run dev              # Run bot
npm run dev:dashboard    # Run dashboard UI
```

**Production**:
```bash
npm run start
```

## Environment Variables

See `.env.example` for required configuration:
- `DATABASE_URL` - MySQL connection string
- `WHALE_ADDRESS` - Address to copy trades from
- `CLOB_API_URL`, `GAMMA_API_URL`, `DATA_API_URL` - Polymarket API endpoints

## Architecture

```
src/
├── index.ts              # Main entry point
├── config/copyConfig.ts  # Bot configuration
├── services/
│   ├── WhaleTracker.ts      # Tracks whale activity
│   ├── TradingExecutor.ts   # Executes trades
│   ├── RealEntryManager.ts  # Manages real trade entries
│   ├── ExitManager.ts       # Handles trade exits
│   ├── PricePoller.ts       # Polls market prices
│   ├── PaperExecutor.ts     # Paper trading mode
│   └── TradeLogger.ts       # Logs trade activity
├── api/dashboardServer.ts   # Dashboard API
└── types/api.ts             # TypeScript types

dashboard/                # React dashboard UI
prisma/schema.prisma      # Database schema
```

## Deployment

The bot includes Railway deployment configuration. See `railway.toml` and `Dockerfile`.
