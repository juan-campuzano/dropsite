# @dropsite/adapter-realtime-ws

The `Realtime` adapter for the Docker deployment. It speaks the subscriber's
half of the AppSync Events WebSocket protocol on `/v1/realtime`, on the API's
own HTTP server, and keeps subscriptions in memory, so it serves one server
process.
