# Dockerfile for Backtest Server + Dashboard
# Combines Python Flask backend with React frontend

FROM node:20-slim AS frontend-builder

WORKDIR /app/backtest-ui
COPY backtest-ui/package*.json ./
RUN npm install
COPY backtest-ui/ ./
RUN npm run build

# Python stage
FROM python:3.11-slim

WORKDIR /app

# Install Python dependencies
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

# Copy Python files
COPY backtest_server.py ./
COPY backtest_strategy.py ./
COPY backtest_accurate.py ./
COPY backtest_optimizer.py ./
COPY backtest_config.json ./

# Copy built frontend from previous stage
COPY --from=frontend-builder /app/backtest-ui/dist ./backtest-ui/dist

# Expose port (Railway sets PORT env var)
EXPOSE 8080

# Start command - use shell form to expand $PORT
CMD ["/bin/sh", "-c", "gunicorn backtest_server:app --bind 0.0.0.0:${PORT:-8080} --workers 2 --timeout 120"]
