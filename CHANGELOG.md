# Customer Order Management changelog

## 2026-12-16

- Added a Telemetry view for the signed-in account. Users can compare web, assistant, MCP tool, and sidebar requests by outcome, REST duration, and trace ID.

## 2026-12-15

- Consolidated order lookup, refund request, and refund approval skills into one plugin shared by ChatGPT Work, Codex, and the Bedrock agent. Added a local Codex marketplace for installation.

## 2026-12-14

- Added a ChatGPT sidebar for browsing, searching, and filtering assigned orders without prompting the assistant.
- Switched the web assistant to a saved Bedrock agent with a separate session for each conversation.

## 2026-12-13

- Routed manual order and refund actions directly to the Orders REST API. The assistant and connected clients use Model Context Protocol (MCP) tools to reach the same API.
- Added follow-up questions and **New chat**. Users can switch the selected order without losing the conversation.
- Combined the ChatGPT Work and Codex installations into one OAuth plugin ZIP.

## 2026-12-12

- Launched the web app and assistant with role-based order access, refund requests, and manager-confirmed approvals.
- Added a manager-only reset that restores the sample orders and invalidates outstanding approval confirmations.
- Added an interactive architecture viewer with animated request flows and SVG export.
