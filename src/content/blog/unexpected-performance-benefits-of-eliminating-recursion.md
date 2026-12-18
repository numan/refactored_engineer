---
title: "The unexpected performance benefits of eliminating recursion"
description: 'How trading recursion for iteration results in refactoring opportunities that result in better performance.'
date: "2026-12-10T13:01:32.967Z"
draft: false
sticky: false
heroImage: ''
showHeroImage: false
tags:
  - zig
  - performance
  - tigerstyle
categories:
  - zig
  - programming
series: []
comments: true
sidebar:
  enable: true
  toc: true
  relatedPosts: true
---

# The unexpected performance benefits of eliminating recursion

I learned about [TigerStyle](https://tigerstyle.dev/) a few months ago and am intrigued by what it promises. Inspired by [NASA’s Power of 10 — Rules for Developing Safety-Critical Code](https://spinroot.com/gerard/pdf/P10.pdf), it promises performance, safety, and reliability in exchange for following a strict coding philosophy.

One of the core safety tenets is to avoid the use of recursion:

> Use **only very simple, explicit control flow** for clarity. **Do not use recursion** to ensure that all executions that should be bounded are bounded. Use **only a minimum of excellent abstractions** but only if they make the best sense of the domain
>

To get more comfortable with TigerStyle, I applied some of the philosophy to [zbtree](https://github.com/numan/zbtree), my performance-oriented implementation of B-trees in [Zig](https://ziglang.org/).

Some of [TigerStyle](https://tigerstyle.dev/) doesn’t make sense for a library like [zbtree](https://github.com/numan/zbtree), but eliminating recursion seemed like the obvious place to start.  To my surprise, converting recursion to iteration opened up performance opportunities I hadn’t considered.

I assume you are familiar with how a [B-tree](https://en.wikipedia.org/wiki/B-tree) works, so I won’t spend time explaining it in this blog post.

## Why recursive B-trees walk twice

`zbtree` is an unmanaged, copy-on-write (COW), order-statistic B-tree in Zig.

An order-statistic tree is a sorted tree augmented with subtree sizes so you can query and mutate items by rank.

```text wrap=false showLineNumbers=false
                  ┌─────────────────────────────┐
                  │ keys:   [    20  │  50    ] │  ← indices 3, 6
                  │ counts: [  3  │  2  │  3  ] │
                  └────────────┬─────┬─────┬────┘
          ┌────────────────────┘     │     └────────────────────┐
          ▼                          ▼                          ▼
┌──────────────────┐       ┌──────────────────┐       ┌──────────────────┐
│ [  5 │ 10 │ 15 ] │       │   [ 30 │ 40 ]    │       │ [ 60 │ 70 │ 80 ] │
└──────────────────┘       └──────────────────┘       └──────────────────┘
    indices 0..2               indices 4..5               indices 7..9
```

Each internal node stores not only child pointers but also `counts[i]`, the number of items in `children[i]`. This enables `O(log n)` positional operations such as `getAt`, `indexOf`, and `deleteAt`.

These counts add work to B-tree mutations because we must keep them accurate:

- On **insert**, we don't know whether a key is a duplicate until we reach the leaf, so we wait until the way back up to increment `branch.counts[child_index]`.
- On **delete**, we don't know whether the key exists or whether removing it will underflow the leaf until we reach the leaf, so we wait until the way back up to decrement counts and rebalance.

In a recursive implementation, the machine call stack handles the return trip. But recursion has a hidden cost: **every operation must unwind every stack frame back to the root**, even though most mutations don't require splitting or rebalancing any nodes.

Why does this matter?

1. You touch every node twice—once on the way down and once on the way back up—causing unnecessary CPU cache thrashing.
2. You can't skip unwinding on the happy path. In a 63-item B-tree (`min_items = 31`), a leaf needs at least 32 inserts after a split before splitting again. Merges happen at a similar rate, and most mutations modify a leaf in place. With recursion, you pay to build and unwind the mutation path for a rare event. With iteration, you choose when to pay that cost.

## Optimistic counting for inserts and deletes

### Before

In the recursive `insertKeyOnlyIntoNonFull`, each level recursed and then checked the return value on the way back up:

```
fn insertKeyOnlyIntoNonFull(self: *Self, gpa: mem.Allocator, node: *Node, key: K, value: V, prefix: u64) !bool {
    const found = searchKeyOnlyWithPrefix(node, key, prefix);
    if (found.found) return false;
    if (node.isLeaf()) {
        insertItemAt(node, found.index, key, value);
        return true;
    }

    const branch = node.branch.?;
    var child_index = found.index;
    try self.makeUniqueChild(gpa, node, child_index);
    if (branch.children[child_index].?.len == max_items) {
        try self.splitChild(gpa, node, child_index);
        const cmp = orderedKeyCompare(node.keys[child_index], key);
        if (cmp == .eq) return false;
        if (cmp == .lt) child_index += 1;
    }

    const inserted = try self.insertKeyOnlyIntoNonFull(branch.children[child_index].?, key, value, prefix);
    if (inserted) branch.counts[child_index] += 1;
    return inserted;
}
```

Recursive `deleteFromNodeWithPrefix` did the same thing in reverse: unwinding every frame to decrement `branch.counts[found.index]` and call `rebalanceChild`:

```
try self.makeUniqueChild(gpa, node, found.index);
const old = try self.deleteFromNodeWithPrefix(branch.children[found.index].?, key, val, prefix);
if (old != null) {
    branch.counts[found.index] -= 1;
    try self.rebalanceChild(gpa, node, found.index);
}
return old;
```

### After

With an iterative loop, we update counts **on the way down,** visiting each node once.

```
fn insertKeyOnlyIntoNonFull(self: *Self, gpa: mem.Allocator, root: *Node, key: K, value: V, prefix: u64) !bool {
    var path: Path = .init();
    var node = root;
    errdefer path.decrementCounts();

    while (true) {
        if (node.isLeaf()) {
            const found = searchLeafForInsert(node, key, prefix);
            // Don't insert the same value
            if (found.found) {
                path.decrementCounts();
                return false;
            }
            insertItemAt(node, found.index, key, value);
            return true;
        }

        const found = searchKeyOnlyWithPrefix(node, key, prefix);
        if (found.found) {
          // decrement here because of optimistic counting
            path.decrementCounts();
            return false;
        }

        const branch = node.branch.?;

        var child_index = found.index;
        try self.makeUniqueChild(gpa, node, child_index);
        if (branch.children[child_index].?.len == max_items) {
            try self.splitChild(gpa, node, child_index);
            const cmp = orderedKeyCompare(node.keys[child_index], key);
            switch (cmp) {
                .eq => {
                    path.decrementCounts();
                    return false;
                },
                .lt => child_index += 1,
                else => {},
            }
        }

        branch.counts[child_index] += 1;
        path.push(node, child_index);
        node = branch.children[child_index].?;
    }
}
```

Deletes follow the exact same pattern (`deleteFromNodeWithPrefix` + `removeMaxAlongPathOptimistic`): decrement counts on descent, roll them back on a miss or OOM, and only call `rebalancePath` if the leaf actually dropped below `min_items`:

```
if (leaf.len < min_items and path.len > 0) self.rebalancePath(gpa, &path);
return old;
```

Most inserts are new keys, and most deletes don't underflow a 30- to 61-item leaf. On the common path, both operations are now strictly one trip down the tree.

## Early-exit rebalancing

When a delete causes a leaf to underflow, B-tree rebalancing either:

1. **Rotates** an item from a sibling, leaving `parent.len` unchanged, or
2. **Merges** two siblings, which removes one separator from `parent`, so `parent` itself might now underflow.

In a recursive delete, you could avoid calling `rebalanceChild` at higher levels by returning a `needs_rebalance` flag alongside the deleted value. Even then, execution still has to unwind through every remaining ancestor frame back to the root, popping frames, checking the flag, and updating `branch.counts` along the way.

Stopping the upward walk completely only works when you combine iteration with optimistic top-down counting. Because counts are already updated on the way down, a rotation leaves zero work for any ancestor above it.

```
fn rebalancePath(self: *Self, gpa: mem.Allocator, path: *const Path) void {
    var i = path.len;
    while (i > 0) {
        i -= 1;
        const entry = path.entries[i];
        if (entry.node.branch.?.children[entry.child].?.len >= min_items) return;
        // Returns false on rotation (parent.len unchanged) -> done!
        if (!self.rebalanceChildSlow(gpa, entry.node, entry.child)) return;
    }
}

// Returns true when siblings were merged (shrinking `parent.len`),
// meaning `parent` itself may now be underfull.
fn rebalanceChildSlow(self: *Self, gpa: mem.Allocator, parent: *Node, child_index: usize) bool {
    if (parent.len == 0) return false;

    const branch = parent.branch.?;

    var i = child_index;
    if (i == parent.len) i -= 1;

    const left = branch.children[i].?;
    const right = branch.children[i + 1].?;
    assertUnique(parent);
    assertUnique(left);
    assertUnique(right);

    if (left.len + right.len < max_items) {
        self.mergeChildren(gpa, parent, i);
        return true;
    } else if (left.len > right.len) {
        rotateFromLeft(parent, i + 1);
        return false;
    } else {
        rotateFromRight(parent, i);
        return false;
    }
}

```

## Spine fast paths (`pushFront`/`pushBack`, `popFront`/`popBack`)

Edge operations take this idea one step further, and we don't even build a `Path` on the common path.

### Before

Recursive `deleteMaxFromNode` pushed a stack frame at every level down the right spine, popped the last item from the rightmost leaf, and unwound every frame to decrement counts and check rebalancing:

```
pub fn deleteMaxFromNode(self: *Self, gpa: mem.Allocator, node: *Node) !Entry {
    if (node.isLeaf()) return removeItemAt(node, node.len - 1);

    const branch = node.branch.?;
    const child_index = node.len;
    try self.makeUniqueChild(gpa, node, child_index);
    const removed = try self.deleteMaxFromNode(gpa, branch.children[child_index].?);
    branch.counts[child_index] -= 1;
    try self.rebalanceChild(gpa, node, child_index);
    return removed;
}
```

### After

When the tree isn't copy-on-write shares(`!self.copied`), `popBack` (`deleteMaxFromNode`) doesn't allocate or populate a `Path` at all. It chases the right spine, decrements counts on the way down, pops the item, and returns. Only on the ~1-in-30 pop that actually underflows the leaf does it call a helper to re-walk the spine and build the `Path` on demand:

```
pub fn deleteMaxFromNode(self: *Self, gpa: mem.Allocator, root: *Node) !Entry {
    if (!self.copied) {
        var node = root;
        while (node.branch) |branch| {
            branch.counts[node.len] -= 1;
            node = branch.children[node.len].?;
        }
        assertUnique(node);
        node.len -= 1;
        const removed = Entry.init(node.keys[node.len], node.values[node.len]);
        if (node.len < min_items and node != root) self.rebalanceRightSpine(gpa, root);
        return removed;
    }
    // copy-on-write path...
}
```

`pushFront` and `pushBack` use the same trick: walk the spine incrementing counts with no `Path`, verify ordering against the edge leaf, insert directly if `node.len < max_items`, and only roll back the spine counts to take the splitting slow path when the edge leaf is full.

In a recursive implementation, this is impossible: the call stack is the path, so you always pay to construct and tear it down whether you need to rebalance/split or not. Every node along the spine is visited twice, even though **96.8%** of the time, you don’t need to for a tree with `max_items == 63`.

## Zero-split, zero-alloc `setKey`

`setKey(key, value)` replaces the value if `key` already exists, or inserts it otherwise.

### Before

Classic top-down B-tree insertion splits full nodes on the way down so that when you reach the leaf, there is guaranteed room. That meant `setKey` started with:

```
if (self.root.?.len == max_items) try self.splitRoot(gpa);
```

and kept splitting full children during descent even when `key` was already in the tree. Updating an existing key in a tree would trigger unnecessary node splits and heap allocations.

### After

With an iterative loop and `Path`, `setKey` never splits on the way down:

```
var path: Path = .init();
var node = root;

while (true) {
    const found = searchKeyOnlyForRead(node, key, prefix);
    if (found.found) return replaceValueAt(node, found.index, value);

    const branch = node.branch orelse {
        if (node.len < max_items) {
            insertItemAt(node, found.index, key, value);
            path.incrementCounts();
            self.len += 1;
            return null;
        }
        return self.setKeySplitSlow(gpa, key, value);
    };

    try self.makeUniqueChild(gpa, node, found.index);
    path.push(node, found.index);
    node = branch.children[found.index].?;
}
```

1. **Existing key:** Found and overwritten in place: zero splits, zero allocations, zero unwind.
2. **New key, non-full leaf (the common insert case):** Inserted in place and call `path.incrementCounts()`.
3. **New key, full leaf (rare):** Bail out to `setKeySplitSlow`, which delegates to `self.insert`.

With recursion, bailing out mid-descent to a splitting fallback means either unwinding a "needs split" signal through every frame, or always paying for two separate traversals (search first, then insert).

## Other optimizations

Not every performance win in `zbtree` came from removing recursion. Some of the biggest speedups would have worked identically in the recursive implementation:

- Shrinking `rc` from `usize` to `u32` and tuning `max_items` so nodes fit cleanly inside `std.heap.smp_allocator` [power-of-two size classes](https://refactoredengineer.com/blog/zig-allocator-size-does-matter/).
- SIMD read/leaf search, branchless binary search, and `u64` prefix routing for strings.
- Replacing `subtreeCount()` rescans with `O(1)` count deltas and `@memcpy` during splits, rotations, and merges.

It also made correctness discipline harder. With optimistic updates, every early return and error path must restore `branch.counts`.

Having `checkInvariants()` verifier, combined with property-based tests with OOM fault injection, made me more confident that I wasn’t trading off seed for correctness.

## Final thoughts

It was challenging to stop thinking about B-tree operations recursively; that approach feels intuitive.

[TigerStyle](https://tigerstyle.dev/) explicitly avoids recursion to keep execution bounded and predictable, with fixed upper bounds on loops and stacks. I expected removing recursion to offer the same benefits: greater safety and predictability, plus perhaps a small speedup from eliminating recursive call overhead.

What I didn’t expect was that iteration would enable new fast paths. Recursion keeps you focused on one subtree at a time, while iteration lets you see and work with the tree as a whole. That shift in perspective mattered more than eliminating call overhead.
