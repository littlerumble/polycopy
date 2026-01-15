#!/bin/sh
# Start script for Railway deployment
# Using hardcoded port 8080 to match Railway's port setting

echo "Starting gunicorn on port 8080"
exec gunicorn backtest_server:app --bind "0.0.0.0:8080" --workers 2 --timeout 120
