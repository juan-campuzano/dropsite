# @dropsite/adapter-ai-bedrock

Implements the `AI` interface from `@dropsite/server` on top of Amazon Bedrock.

It calls `ConverseStream` with the region and IAM role of the environment, so
it holds no key. The role needs `bedrock:InvokeModelWithResponseStream` on the
model.
