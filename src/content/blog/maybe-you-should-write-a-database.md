---
title: "Maybe you SHOULD write a database"
description: "Postgres don't scale for all class of problems. Maybe sometimes it IS a good idea to write a database"
date: "2026-12-17T22:12:58.682Z"
draft: false
sticky: false
heroImage: ''
showHeroImage: false
tags:
  - database
  - opinion
  - postgres
categories:
  - opinion
series: []
comments: true
sidebar:
  enable: true
  toc: true
  relatedPosts: true
---

# Maybe you SHOULD write a database

> "Never write a database. Even if you want to, even if you think you should. Resist. Never write a database. Unless you have to write a database. But you don't.”
[- **Charity Majors**](https://x.com/mipsytipsy/status/1707661770687758401)
>

But why not?

Online Analytical Processing (OLAP) workloads have moved off general-purpose databases to systems built for them, like [ClickHouse](https://clickhouse.com/), [DuckDB](https://duckdb.org/), [Snowflake](https://www.snowflake.com/) and [BigQuery](https://cloud.google.com/bigquery).

Online Transactional Processing (OLTP) hasn't. We still reach for a general-purpose database like [PostgreSQL](https://www.postgresql.org/) or MySQL, and when it stops scaling, we shard it: with distributed databases like [CockroachDB](https://www.cockroachlabs.com/), [YugabyteDB](https://www.yugabyte.com/), [TiDB](https://www.pingcap.com/) and [Google Cloud Spanner](https://cloud.google.com/spanner), or sharding layers like [Vitess](https://vitess.io/), [PgDog](https://pgdog.dev/), [Citus](https://www.citusdata.com/), [Neki](https://planetscale.com/docs/postgres/sharding) and [Multigres](https://multigres.com/).

The problems with large OLTP workloads and the databases we use to handle them are:

1. Because OLTP databases are general-purpose databases, they can’t optimize scale problems for specific use cases
2. SQL is a leaky abstraction: at scale, it makes you think about how your data is stored and how your queries are executed

## OLTPs are online general-purpose databases

For this post, I’ll focus on Postgres. Most of this probably applies to MySQL too, but I don’t use it as much, so we’ll assume it has similar problems 😛.

A Database Management System (DBMS) understands tables, rows, indexes, and locks. This abstraction has served us well for more than 50 years, but it is beginning to show its age.

It doesn’t know what your data *means*. It doesn’t know that a number only increases, that a column represents someone’s read position in a log, that two rows must always balance, or that most writes will hit a handful of rows. It treats every workload alike.

That generality is exactly why it’s the right default for most data: you can model almost anything, query it in ways you didn’t anticipate, and trust it to stay correct. But it also means the database can’t optimize for the shape of your hottest workload. A database that treats everything as rows can scale only by adding more indexes, more locks, and more machines.

Sharding doesn’t change this. The distributed OLTP databases and sharding layers mentioned in the introduction spread rows across machines, but they don’t change what a row is:

- **A hot row is still a single row.** If most writes touch the same row, it remains on one shard, behind one lock; adding shards won’t help.
- **Queries that span shards become scatter-gathers.** Any read that needs data keyed differently from your shard key has to ask every shard and combine the results.
- **Transactions that span shards get slower.** In distributed SQL, a transaction that touches rows on two shards requires a distributed commit, with consensus round trips between nodes while it holds locks.

You have to pick one shard key, and every access pattern that doesn’t match it pays the price.

## What about Postgres extensions?

A quick word for Postgres fans. You might argue you can build these primitives as Postgres extensions, and [many](https://www.tigerdata.com/) [companies](https://github.com/citusdata/citus) [do](https://github.com/Mooncake-Labs/pg_mooncake) [this](https://github.com/tensorchord/VectorChord). But an extension still lives inside Postgres’s execution model: one transaction per connection, row locks, a commit per transaction. Those are the things the examples above ran into. Once you’ve replaced those, you’re using Postgres as a library and have built a custom database.

## Why SQL is a bad abstraction

SQL is the de facto interface for interacting with a database. It is a robust interface, and we’ve certainly pushed its limits, but it was designed over 50 years ago for workloads that couldn’t even be imagined at the time, and it struggles at surprisingly modest loads.

The problem is that SQL is a leaky abstraction. Because it is declarative, the query planner decides *how* to execute your query, and in almost every performance-sensitive use case, you care about the plan it chooses. James Cowling and Sujay Jayakar have a great talk on this [exact topic](https://youtu.be/dS9jtih4dI4?si=jZ-v_QAInkyurjg4) that is worth a watch.

The planner isn’t bad. It does the best it can with what it’s been told. The problem is that SQL gives you no way to tell it the things that matter most at scale:

- **Ordering.** “Apply these operations in this order, and let each one succeed or fail on its own.” SQL only offers one big atomic transaction or many separate ones.
- **Structure.** “These rows are a log, and this number is a position in it.” SQL sees rows to lock, update and count.
- **Shape of the work.** “These are 300 already-sorted lists; merge them and stop after 50 results.” SQL sees a join followed by a sort.
- **Who is asking.** The right plan for a user with 5 rows and a user with 5 million rows is often the opposite. The planner only has averages.

So you end up smuggling those facts in by hand: lock ordering clauses to avoid deadlocks, isolation levels to keep reads consistent, and query rewrites that spell out the execution plan the planner wouldn’t find on its own. At that point you’re no longer using a declarative language. You’re writing a plan in a language that wasn’t designed for writing plans.

## Two example problems

Let's look at two problems and how you'd solve them with a typical RDBMS:

### Double-entry accounting

Double-entry accounting is a method of bookkeeping in which every transaction is recorded with equal and opposite debit and credit entries, thus "balancing the books”. This is what a typical schema might look like.

```sql
CREATE TABLE accounts (
    id               BIGINT PRIMARY KEY,
    ledger           INT     NOT NULL,          -- currency / asset class, e.g. 840 = USD
    code             SMALLINT NOT NULL,         -- account type: user wallet, revenue, fees...
    flags            INT     NOT NULL DEFAULT 0,-- e.g. debits_must_not_exceed_credits
    debits_pending   BIGINT  NOT NULL DEFAULT 0,
    debits_posted    BIGINT  NOT NULL DEFAULT 0,
    credits_pending  BIGINT  NOT NULL DEFAULT 0,
    credits_posted   BIGINT  NOT NULL DEFAULT 0,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE transfers (
    id                 BIGINT PRIMARY KEY,      -- client-generated, gives idempotency
    debit_account_id   BIGINT NOT NULL REFERENCES accounts(id),
    credit_account_id  BIGINT NOT NULL REFERENCES accounts(id),
    amount             BIGINT NOT NULL CHECK (amount > 0),
    ledger             INT    NOT NULL,
    code               SMALLINT NOT NULL,       -- reason: purchase, refund, payout...
    pending_id         BIGINT REFERENCES transfers(id), -- for two-phase (auth/capture)
    flags              INT    NOT NULL DEFAULT 0,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (debit_account_id <> credit_account_id)
);

```

This is what a typical transfer might look like from one account to another in SQL

```sql
BEGIN;

-- Lock both rows in a consistent order to avoid deadlocks
SELECT id, debits_posted, credits_posted, flags
FROM accounts
WHERE id IN ($debit_id, $credit_id)
ORDER BY id
FOR UPDATE;

-- Application checks: same ledger? sufficient balance?
-- (credits_posted - debits_posted >= amount for the debit account)

INSERT INTO transfers (id, debit_account_id, credit_account_id, amount, ledger, code)
VALUES ($transfer_id, $debit_id, $credit_id, $amount, 840, 1);

UPDATE accounts SET debits_posted  = debits_posted  + $amount WHERE id = $debit_id;
UPDATE accounts SET credits_posted = credits_posted + $amount WHERE id = $credit_id;

COMMIT;
```

This simple transfer is a good example

#### Deadlocks and Read Committed

Let's examine the first statement in the transaction:

```sql
SELECT id, debits_posted, credits_posted, flags
FROM accounts
WHERE id IN ($debit_id, $credit_id)
ORDER BY id
FOR UPDATE;
```

Why `ORDER BY id`? Suppose one transaction transfers from A to B while another transfers from B to A. If each locks its debit account first, each can hold one lock while waiting for the other. Without `ORDER BY`, the query plan determines the order in which rows are locked. Sorting by `id` ensures every transaction acquires locks in the same global order, preventing a deadlock cycle.

What about `FOR UPDATE`? Why include it? By default, Postgres uses the [read-committed](https://www.postgresql.org/docs/current/transaction-iso.html#XACT-READ-COMMITTED) isolation level. Under this level, the balance can change during our transaction if another transaction commits its changes first.

Before we make the transfer, we’ve already had to consider query planner internals, isolation levels, and database configuration.

#### Round trips and latency

```sql
BEGIN;

-- Round Trip 1
SELECT id, debits_posted, credits_posted, flags
FROM accounts
WHERE id IN ($debit_id, $credit_id)
ORDER BY id
FOR UPDATE;

-- Application checks: same ledger? sufficient balance?
-- (credits_posted - debits_posted >= amount for the debit account)

-- Round Trip 2
INSERT INTO transfers (id, debit_account_id, credit_account_id, amount, ledger, code)
VALUES ($transfer_id, $debit_id, $credit_id, $amount, 840, 1);

-- Round Trip 3
UPDATE accounts SET debits_posted  = debits_posted  + $amount WHERE id = $debit_id;
-- Round Trip 4
UPDATE accounts SET credits_posted = credits_posted + $amount WHERE id = $credit_id;

-- Round Trip 5
COMMIT;
```

The annotated SQL example above illustrates why SQL can become a scalability bottleneck: safely executing a double-entry transfer takes five round trips between the application and database servers.

Typical scaling solutions like sharding also struggle with double-entry accounts. A few hot accounts such as platform fee or bank settlement accounts often handle most transfers, and the first statement effectively prevents the database from processing transfers in parallel.

Another, less obvious issue is **that transaction throughput** is limited by **network latency** between the application and database servers. Locks remain held throughout the transaction, so latency on any round trip involving a hot account can bring the database to a halt.

As a rough estimate, with 1 ms per round trip and about 1 ms to fsync the commit, a hot account’s lock is held for roughly 6 ms. That limits the account to about 170 transfers per second, regardless of how much hardware you add. If every transfer pays a platform fee, that becomes the ceiling for the entire system.

You can collapse this into a single statement with a CTE, and you should. But most application code looks like the above, because ORMs make it the natural way to write it. And even at one round trip, every transfer still takes its own lock on the hot account and waits for its own commit.

#### Stored procedures don’t save you

A common suggestion is to “just use a stored procedure”:

```sql
CREATE FUNCTION transfer(p_id BIGINT, p_debit BIGINT, p_credit BIGINT, p_amount BIGINT)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
 PERFORM 1 FROM accounts WHERE id IN (p_debit, p_credit) ORDER BY id FOR UPDATE;
-- balance check omitted for brevity
  INSERT INTO transfers (id, debit_account_id, credit_account_id, amount, ledger, code)
  VALUES (p_id, p_debit, p_credit, p_amount, 840, 1);
  UPDATE accounts SET debits_posted  = debits_posted  + p_amount WHERE id = p_debit;
  UPDATE accounts SET credits_posted = credits_posted + p_amount WHERE id = p_credit;
END $$;
```

This removes the round trips, which helps. But every transfer is still its own transaction: it takes a row lock, writes a new version of the hot account row, and waits for its own commit. You’ve moved the loop to the server; you haven’t removed it.

The next step is batching: 1,000 transfers in one transaction, one commit. But SQL transactions are all-or-nothing, so one transfer with insufficient funds rolls back all 1,000. Getting per-transfer results means a savepoint per transfer, and Postgres [can stall under load](https://about.gitlab.com/blog/why-we-spent-the-last-month-eliminating-postgresql-subtransactions/) once a transaction has a bunch of them open. “Apply these in order, let each succeed or fail on its own, commit once” isn’t something SQL can say.

### Chat messages

Chat apps like Slack and Discord look like a good fit for a relational database: workspaces have channels, channels have members, members post messages. But a chat app is really a set of append-only **logs** (one per channel), each read by many readers who each have their own **cursor** (their read position).

This is what a typical schema might look like:

```sql
CREATE TABLE channels (
    id                BIGINT PRIMARY KEY,
    workspace_id      BIGINT NOT NULL,
    name              TEXT NOT NULL,
    last_message_seq  BIGINT NOT NULL DEFAULT 0,
    last_message_at   TIMESTAMPTZ
);

CREATE TABLE channel_members (
    channel_id     BIGINT NOT NULL REFERENCES channels(id),
    user_id        BIGINT NOT NULL,
    last_read_seq  BIGINT NOT NULL DEFAULT 0,     -- the user's cursor into this channel
    muted          BOOLEAN NOT NULL DEFAULT false,
    PRIMARY KEY (channel_id, user_id)
);

CREATE INDEX ON channel_members (user_id);

CREATE TABLE messages (
    channel_id  BIGINT NOT NULL REFERENCES channels(id),
    seq         BIGINT NOT NULL,                   -- position in the channel's log
    author_id   BIGINT NOT NULL,
    body        TEXT NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (channel_id, seq)
);
```

Every core operation in a chat app runs into a different SQL limitation.

#### Sending a message

Each message needs the next position in the channel’s log:

```sql
BEGIN;

UPDATE channels
SET last_message_seq = last_message_seq + 1, last_message_at = now()
WHERE id = $channel_id
RETURNING last_message_seq;

INSERT INTO messages (channel_id, seq, author_id, body)
VALUES ($channel_id, $seq, $author_id, $body);

COMMIT;
```

Does this look familiar? The `channels` row is a hot account. Every message in `#general` for a 50,000-person workspace waits on the row lock held by the message before it.

Why not just use a Postgres sequence or a `BIGSERIAL`? Because sequences aren’t transactional. A rolled-back insert burns a number, so `seq` gets gaps. That seems harmless, but it matters when you want to count unread messages for each user efficiently.

#### Unread counts

The sidebar shows every channel you’re in, sorted by latest activity, with an unread count:

```sql
SELECT c.id, c.name, c.last_message_at,
       (SELECT count(*)
        FROM messages m
        WHERE m.channel_id = c.id
          AND m.seq > cm.last_read_seq) AS unread
FROM channel_members cm
JOIN channels c ON c.id = cm.channel_id
WHERE cm.user_id = $user_id
ORDER BY c.last_message_at DESC;
```

If `seq` were gapless and messages were never deleted, the unread count would be a subtraction: `c.last_message_seq - cm.last_read_seq`. SQL only sees rows, so it counts them, one channel at a time, for every channel you’re in, every time the sidebar loads.

You can store the subtraction yourself, but only if `seq` is gapless, and gapless sequences are what gave us the hot row in the previous section. You get to choose: a lock on every write, or a `count(*)` per channel on every read.

#### “All unreads”

Slack has an “All unreads” view: new messages from every channel you’re in, merged in time order. Here’s the naive version:

```sql
SELECT m.*
FROM channel_members cm
JOIN messages m
  ON m.channel_id = cm.channel_id AND m.seq > cm.last_read_seq
WHERE cm.user_id = $user_id
  AND NOT cm.muted
ORDER BY m.created_at
LIMIT 50;
```

What this query actually needs is a k-way merge. Each channel’s messages are already sorted by the primary key. If you’re in 300 channels, you have 300 sorted lists, each with its own starting point.

SQL has no way to say “these are N sorted streams, merge them and stop early”. So the planner either reads every unread message in every channel and sorts the lot, or walks messages in time order and checks each one against your memberships. Which plan is right depends on who is asking: a user in 5 quiet channels and a user in 300 busy ones need opposite plans.

The planner only has averages, and once a prepared statement has run enough times, Postgres may switch it to a generic plan that is used every time.

To get the plan you actually want, you end up writing it by hand:

```sql
SELECT m.*
FROM channel_members cm
CROSS JOIN LATERAL (
    SELECT *
    FROM messages
    WHERE channel_id = cm.channel_id
      AND seq > cm.last_read_seq
    ORDER BY seq
    LIMIT 50                     -- no single channel can contribute more than 50
) m
WHERE cm.user_id = $user_id
  AND NOT cm.muted
ORDER BY m.created_at
LIMIT 50;
```

That’s still up to 15,000 rows read and sorted to return 50. And notice what happened: to get decent performance out of a *declarative* language, we wrote the execution plan inside the query.

#### Read markers

Every time you open a channel or scroll to the bottom, your cursor moves:

```sql
UPDATE channel_members
SET last_read_seq = $seq
WHERE channel_id = $channel_id AND user_id = $user_id;
```

It’s tiny, but it happens constantly, for every user, in every channel. Under Postgres’s MVCC, each `UPDATE` writes a new version of the row and leaves a dead one behind for vacuum to clean up. The busiest table in your chat app isn’t `messages`. It’s the table of cursors.

Postgres can often clean these up within the page, but every scroll is still creates a new row version and a write to the WAL.

#### What a chat-specific database would do

Most of these problems disappear if the database understands logs and cursors:

- **Each channel is an append-only log.** Appending assigns the next offset at commit time. No counter row needs locking.
- **Each membership is a cursor into a log.** Unread count is `head - cursor`, a subtraction, not a `count(*)`. Moving a cursor is an in-place update of a single number, not a new row version.
- **Merging logs is built in.** “All unreads” is a k-way merge with early termination. Fast and memory-efficient.

## We need better OLTP primitives

The interesting thing about both examples is that they aren’t one-off problems. Each one is a **primitive** that shows up across lots of different problems:

- **Double-entry accounting:** payments, wallets, inventory, rate limits and quotas, reservations and holds.
- **Log with cursors:** chat, notification inboxes, chronological activity feeds, offline and mobile sync, webhooks, CDC consumers and, with leases added, job queues.

So, should every application build a database? Probably not, but if you're at the point of sharding and dealing with all the complexities that come with it, or writing custom Postgres storage engines, I would consider it! RDMSs are a bad fit for your problem domain and you'd probably benfit from a better primitive.

This isn’t a new idea. In 2005, Michael Stonebraker and Uğur Çetintemel argued that [“one size fits all”](https://doi.org/10.1109/ICDE.2005.1) was over and that databases would split into specialized engines. Analytics proved them right: nobody runs a data warehouse on a row store anymore. OLTP is the part that hasn’t caught up.

[TigerBeetle](https://tigerbeetle.com/) shows what catching up looks like. By designing for double-entry accounting alone, it claims two to three orders of magnitude more throughput than a general-purpose database. Joran Dirk Greef’s talk [1000x: The Power of an Interface for Performance](https://www.youtube.com/watch?v=yKgfk8lTQuE) makes the case that the gain comes from the interface, not from low-level tuning.

How do you know a workload is a candidate?

- A handful of hot rows set your throughput ceiling
- You’re writing execution plans by hand: lock ordering, `LATERAL` joins, `SKIP LOCKED`.
- The problem matches a primitive with a small, stable set of operations.

Specializing has a cost. A second database is a second system to run, and no transaction spans both. Shopify’s [inventory reservations](https://shopify.engineering/scaling-inventory-reservations) are a good reminder: they moved reservations out of Redis and back into MySQL so they could share a transaction with the inventory ledger. Making that scale took one row per sellable unit, `SKIP LOCKED`, a specific isolation level and careful lock ordering. It worked, but it took almost every trick in the book to make it scale.

None of this means throwing out Postgres. Keep it for the bulk of your data, where its generality is a strength. But when one workload dominates your scaling problems, the answer may not be a bigger cluster or a cleverer shard key. It may be a database that understands what that data is.

## References

**Courses and talks**

- [CMU 15-445/645: Intro to Database Systems](https://15445.courses.cs.cmu.edu/fall2025/) by Andy Pavlo.
- [1000x: The Power of an Interface for Performance](https://www.youtube.com/watch?v=yKgfk8lTQuE) by Joran Dirk Greef (TigerBeetle).
- [Redesigning OLTP for a New Order of Magnitude](https://www.infoq.com/presentations/redesign-oltp/) by Joran Dirk Greef, QCon.
- [TigerBeetle: Magical Memory Tour!](https://db.cs.cmu.edu/events/databases-2022-tigerbeetle-magical-memory-tour-joran-dirk-greef/) by Joran Dirk Greef, CMU Database Group seminar.
- [James Cowling and Sujay Jayakar on SQL as an interface](https://youtu.be/dS9jtih4dI4?si=jZ-v_QAInkyurjg4).

**Articles**

- Joran Dirk Greef, [Rediscovering Transaction Processing From History and First Principles](https://tigerbeetle.com/blog/2024-07-23-rediscovering-transaction-processing-from-history-and-first-principles/).
- Jay Kreps, [The Log: What every software engineer should know about real-time data’s unifying abstraction](https://engineering.linkedin.com/distributed-systems/log-what-every-software-engineer-should-know-about-real-time-datas-unifying).
- Shopify Engineering, [Scaling inventory reservations](https://shopify.engineering/scaling-inventory-reservations).
- GitLab, [Why we spent the last month eliminating PostgreSQL subtransactions](https://about.gitlab.com/blog/why-we-spent-the-last-month-eliminating-postgresql-subtransactions/).
- Discord, [Why Discord is switching from Go to Rust](https://discord.com/blog/why-discord-is-switching-from-go-to-rust).
- PostgreSQL documentation, [Transaction Isolation](https://www.postgresql.org/docs/current/transaction-iso.html).
