# @dropsite/adapter-realtime-appsync

The `Realtime` adapter for AWS: the API publishes to an AppSync Events API
with its IAM role. It also holds the Event API's Lambda authorizer, which
checks a subscriber's ticket without a database.
