---
title: "With Zig's Allocator, Size Does Matter"
description: "How Zig's smp allocator impacts performance"
date: '2026-12-02'
draft: false
sticky: false
showHeroImage: false
tags:
  - zig
  - performance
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
I recently spent some time implementing a [B-tree in Zig](https://github.com/numan/zbtree) to build a high-performance version using data-oriented design principles.

Largely inspired by [tidwall/btree](https://github.com/tidwall/btree) written in Go, and my goal was to outperform the Go version by leveraging Zig’s explicit memory management and `comptime` feature.

However, in a few cases during random insert operations, the Go implementation performed meaningfully better.

The culprit turned out to be how the Zig allocator I was using allocates chunks when requesting memory.

## The node

This is a simplified version, but my implementation of B-tree defines a node as the following:

```zig
const std = @import("std");
const testing = std.testing;

pub fn BtreeNodeTypes(
    comptime K: type,
    comptime V: type,
    comptime use_prefix: bool,
    comptime max_node_items: ?u8,
) type {
    return struct {
        /// Maximum number of key/value items stored directly in one node.
        pub const max_items: usize = if (max_node_items != null) max_node_items else 63;

        /// Maximum number of child pointers in an internal node.
        pub const fanout: usize = max_items + 1;

        // A node stores sorted key/value items. If `branch` is null it is a
        // leaf; otherwise `branch` stores the child pointers between items.
        pub const Node = struct {
            const NodeSelf = @This();

            keys: [max_items]K align(64) = undefined,
            values: [max_items]V = undefined,
            len: u8 = 0,
            branch: ?*Branch = null,
            // This is used to do thread-safe, copy-on-write operations
            // Can be ignored for the purposes of this blog post.
            rc: std.atomic.Value(u32) = std.atomic.Value(u32).init(0),

            pub fn init() NodeSelf {
                return .{};
            }

            pub fn isLeaf(node: *const Node) bool {
                return node.branch == null;
            }
        };

        // Extra data for internal nodes. `children[i]` contains items that sort
        // before `keys[i]`, and `children[len]` contains items after the last
        // key. `counts[i]` is the total number of items in `children[i]`.
        pub const Branch = struct {
            const BranchSelf = @This();

            children: [fanout]?*Node = @splat(null),
            counts: [fanout]usize = @splat(0),
            prefixes: if (use_prefix) [max_items]u64 else void = if (use_prefix) @splat(0) else {},

            pub fn init() BranchSelf {
                return .{};
            }
        };
    };
}

```

If you size out a node with `u64` keys and no values, each node is `576 bytes`:

- Keys: 63 * 8 = 504 bytes.
- Values: 0 bytes.
- branch: 8 bytes.
- rc: 4 bytes.
- len: 1 byte.

```zig
test "the size of a node for a u64 key is 576 bytes" {
    const NodeTypes = BtreeNodeTypes(
        u64,
        void,
        false,
        63,
    );

    try testing.expectEqual(576, @sizeOf(NodeTypes.Node));
}
```

## SMP allocator

Zig uses the SMP allocator in `-Doptimize=fast` builds. I chose to use the same for benchmarks. As of Zig `0.17.1`, the SMP allocator allocates memory in slots. The slot size is determined by the largest of:

1. `@sizeOf(T)` rounded up to a power of two
2. `@alignOf(T)`
3. `8 bytes`

Anything larger than a page gets allocated the minimum number of pages needed to fit the data.

## Memory usage

For our node that's a `576 byte` node in a `1024 byte` slot.  **43.75%** padding.

Compared to Go, which has more [slot sizes](https://github.com/golang/go/blob/go1.27.4/src/internal/runtime/gc/sizeclasses.go#L33) for its memory allocator:

```zig
   // class  bytes/obj  bytes/span  objects  tail waste  max waste  min align
   ...
   //    26        512        8192       16           0      6.05%        512
   //    27        576        8192       14         128     12.33%         64
   //    28        640        8192       12         512     15.48%        128
   ...
   //    32       1024        8192        8           0     12.40%       1024
```

For bigger trees, you can imagine how this really adds up. For a tree with **10M** nodes in Zig using the SMP Allocator and sequential inserts, we end up with **147 MiB** of padding:

| 63 items per node | 61 items per node | Memory saved |
| --- | --- | --- |
| 324.9 MiB | 178.5 MiB | 146.4 MiB (45.1%) |

Reducing the item count by 2 lets us fit the entire node in a `512 byte` slot, giving us much less wasted space.

## Performance

Wasted space has a measurable performance impact for random inserts, where we can fit fewer nodes into the same cache lines.

| Insert order | 63 items (ns/insert) | 61 items (ns/insert) | 61 items faster by |
| --- | --- | --- | --- |
| seq | 12.0 | 11.8 | 1.7% |
| rand | 195.2 | 159.8 | 18.1% |

For sequential inserts, the inserts go into the rightmost leaf, which is very likely to remain in the cache, so there's no real performance impact.

For the random inserts, the target node is less likely to be in the cache, so you end up paying a higher price for a cache miss.

## Why not a custom allocator?

As an alternative to resizing the node, I could have gone in with a custom allocator in the same vein as Go's with a much greater variety of slot sizes.

The allocator is the library user's choice, so having performance tied to a custom allocator seemed like the wrong thing to do. A library user isn't going to be using a 3rd-party allocator just for the sake of performance and is much more likely to be using the standard library allocator.

Providing configurations to adjust the node size, with reasonable defaults, seemed like a better approach.
