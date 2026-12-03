# Admin Dashboard

Usage statistics and system monitoring for administrators.

![Dashboard](/images/dashboard.jpg)

## Features

- **User activity metrics** — Track usage with time-based filtering (today/week/month)
- **Per-user breakdown** — Detailed stats including messages, sessions, requests, and traffic
- **Agent monitoring** — Connected agent status and latency monitoring
- **Mobile-responsive** — Card layout adapts to all screen sizes

## Offline Agent retention

The Server checks at startup and hourly and removes an offline Agent's dashboard inventory record once more than 30 days have passed since its last known connection or heartbeat, whichever is later. Currently registered Agents are kept, even on long-lived connections. Reconnecting adds the Agent back to the inventory. This cleanup does not delete Sessions, transcripts, Project membership, aggregate usage statistics, or usage watermarks, and does not contact the Agent.
