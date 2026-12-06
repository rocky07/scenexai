# TODO: next steps

## Blocked on AWS admin
- [ ] **Create the RDS PostgreSQL database** (Aurora cluster `scenex-ai-db` exists; confirm its settings).
  - Enable the `pgvector` extension.
  - Create an app database user with password login (not IAM-only), with rights limited to this app's database.
  - Share the endpoint, port, database name, and user name with the developer. Send the password through a secure channel only.
  - Allow inbound TCP 5432 from the EC2 instance's security group, and from the developer's IP while setting up.
- [ ] Upgrade the EC2 instance (currently t3.micro, 908 MB RAM, no swap) to at least t3.small.
- [ ] Create a private S3 bucket for customer uploads, with block public access on, and an IAM role for the API and worker to read and write only `companies/*`.
- [ ] Create an SQS queue (with a dead-letter queue) for upload processing, and send S3 "object created" events to it.

## Phase 0: foundation
- [ ] Move data from `server/data/db.json` to Postgres (users, companies, sessions, chats, messages, plugins, drafts, briefings, scheduled tasks).
- [ ] Enable `pgvector` and create a `chunks` table (company_id, document_id, text, embedding, created_at), with an index on company_id.
- [ ] Keep the JSON store working until the migration is verified.

## Phase 1: upload pipeline
- [ ] API endpoint that returns a presigned S3 upload URL under `companies/<company_id>/`.
- [ ] Document records with status: `uploaded` → `processing` → `ready` / `failed`.
- [ ] Worker that reads the SQS queue, with retries and back-off when the local AI PC is offline.
- [ ] Show each document's status in the app.

## Phase 2: processing
- [ ] Text, PDF, and Word: extract text, split into chunks of about 600 tokens with overlap.
- [ ] Images: describe the image and read any text with a vision model (for example `qwen2.5vl:3b`, check it's available in the installed Ollama version). Store the description as a text chunk.
- [ ] Embed chunks with `nomic-embed-text` on the local Ollama. Store the chunk text, vector, and company ID together.
- [ ] Decide whether scanned PDFs need OCR (Amazon Textract).

## Phase 3: answering with context
- [ ] For a chat question: embed the question, find the closest chunks for that company only, send those chunks with the question to `qwen2.5:3b`.
- [ ] Show source file names with each answer.

## Phase 4: speed
- [ ] Give chat jobs priority over ingestion jobs in the local queue.
- [ ] Keep chat history short and cap context size.
- [ ] Stream replies to the browser as they are generated.
- [ ] Cache retrieved chunks for repeated questions.

## Open decisions
- [ ] Is the local PC always on? If not, consider a GPU server in AWS (for example g4dn).
- [ ] Which image types matter (product photos, menus, scanned documents)? This decides whether OCR is needed.
- [ ] Are documents private to one company (local models only) or shareable (hosted services allowed)?

## Known issues to fix later
- [ ] Reverse SSH tunnel from the Windows PC is fragile. Consider Tailscale or a VPN.
- [ ] Timed-out local AI jobs keep running in the background and block the queue.
- [ ] Facebook and LinkedIn app review and permissions are still pending.
