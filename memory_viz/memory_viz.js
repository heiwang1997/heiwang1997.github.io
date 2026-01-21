'use strict';

import * as d3 from "https://esm.sh/d3@7";
import {axisLeft} from "https://esm.sh/d3-axis@3";
import {scaleLinear} from "https://esm.sh/d3-scale@4";
import {zoom, zoomIdentity} from "https://esm.sh/d3-zoom@3";
import {brushX} from "https://esm.sh/d3-brush@3";

// Vibrant color palette optimized for dark backgrounds
const schemeTableau10 = [
  '#60a5fa',  // bright blue
  '#f59e0b',  // amber
  '#ef4444',  // red
  '#34d399',  // emerald
  '#a78bfa',  // violet
  '#fbbf24',  // yellow
  '#f472b6',  // pink
  '#38bdf8',  // sky blue
  '#fb923c',  // orange
  '#94a3b8',  // slate
];

function version_space() {
  const version = {};
  return (addr, increment) => {
    if (!(addr in version)) {
      version[addr] = 0;
    }
    const r = version[addr];
    if (increment) {
      version[addr]++;
    }
    return r;
  };
}

function Segment(addr, size, stream, frames, version, user_metadata) {
  return {addr, size, stream, version, frames, user_metadata};
}

function Block(addr, size, requested_size, frames, free_requested, version, user_metadata) {
  return {addr, size, requested_size, frames, free_requested, version, user_metadata};
}

function EventSelector(outer, events, stack_info, memory_view) {
  const events_wrapper = outer
    .append('div')
    .attr('class', 'event-list-panel')
    .attr('style', 'grid-column: 1; grid-row: 1;');
  
  events_wrapper.append('div')
    .attr('class', 'panel-header')
    .text('Event Log');

  const events_div = events_wrapper
    .append('div')
    .attr('class', 'event-list');

  const events_selection = events_div
    .selectAll('pre')
    .data(events)
    .enter()
    .append('pre')
    .text(e => formatEvent(e));

  let selected_event_idx = null;

  const es = {
    select(idx) {
      if (selected_event_idx !== null) {
        const selected_event = d3.select(
          events_div.node().children[selected_event_idx],
        );
        selected_event.classed('selected', false);
      }
      if (idx !== null) {
        const div = d3.select(events_div.node().children[idx]);
        div.classed('selected', true);
        const [reserved, allocated] = memory_view.draw(idx);
        const enter = () => eventStack(div.datum(), allocated, reserved);
        stack_info.highlight(enter);
        div.node().scrollIntoViewIfNeeded(false);
      } else {
        memory_view.draw(0);
      }
      selected_event_idx = idx;
    },
  };
  d3.select('body').on('keydown', (event) => {
    const key = event.key;
    const actions = {ArrowDown: 1, ArrowUp: -1};
    if (selected_event_idx !== null && key in actions) {
      const new_idx = selected_event_idx + actions[key];
      es.select(Math.max(0, Math.min(new_idx, events.length - 1)));
      event.preventDefault();
    }
  });

  stack_info.register(
    events_selection,
    t => eventStack(t.datum()),
    _t => {},
    d => es.select(d.datum().idx),
  );

  return es;
}

function formatSize(num) {
  const orig = num;
  // https://stackoverflow.com/questions/1094841/get-human-readable-version-of-file-size
  const units = ['', 'Ki', 'Mi', 'Gi', 'Ti', 'Pi', 'Ei', 'Zi'];
  for (const unit of units) {
    if (Math.abs(num) < 1024.0) {
      return `${num.toFixed(1)}${unit}B (${orig} bytes)`;
    }
    num /= 1024.0;
  }
  return `${num.toFixed(1)}YiB`;
}
function formatAddr(event) {
  const prefix = event.action.startsWith('segment') ? 's\'' : 'b\'';
  return `${prefix}${event.addr.toString(16)}_${event.version}`;
}
function formatEvent(event) {
  const stream =
    event.stream === null ? '' : `\n              (stream ${event.stream})`;
  switch (event.action) {
    case 'oom':
      return `OOM (requested ${formatSize(event.size)}, Device has ${formatSize(
        event.device_free,
      )} memory free)${stream}`;
    case 'snapshot':
      return 'snapshot';
    default:
      return `${event.action.padEnd(14)} ${formatAddr(event).padEnd(
        18,
      )} ${formatSize(event.size)}${stream}`;
  }
}

function eventStack(e, allocated, reserved) {
  let event = escapeHtml(formatEvent(e));
  if (reserved !== undefined) {
    event = `(${escapeHtml(formatSize(allocated))} allocated / ${escapeHtml(formatSize(
      reserved,
    ))} reserved)\n${event}`;
  }
  const user_metadata_str = format_user_metadata(e.user_metadata);
  const frames_str = format_frames(e.frames);
  return event + '\n' + (user_metadata_str ? escapeHtml(user_metadata_str) + '\n' : '') + frames_str;
}

function hashCode(num) {
  const numStr = num.toString();
  let hash = 0;
  for (let i = 0; i < numStr.length; i++) {
    const charCode = numStr.charCodeAt(i);
    hash = (hash << 5) - hash + charCode;
    hash = hash & hash; // Convert to 32-bit integer
  }
  return hash;
}

function addStroke(d) {
  d.attr('stroke', '#fbbf24')
    .attr('stroke-width', '2')
    .attr('vector-effect', 'non-scaling-stroke');
}

function removeStroke(d) {
  d.attr('stroke', null);
}

function calculate_fragmentation(blocks, sorted_segments) {
  const sorted_blocks = Object.values(blocks).sort((a, b) => {
    // See Note [Sort BigInt and Number Safely]
    if (a.addr === b.addr) return 0;
    return a.addr < b.addr ? -1 : 1;
  });
  let block_i = 0;
  let total_size = 0;
  let sum_squared_free = 0;
  for (const seg of sorted_segments) {
    let addr = seg.addr;
    total_size += seg.size;
    // See Note [BigInt and Number Safe Arithmetic]
    const seg_end =
      seg.addr + (typeof seg.addr === "bigint" ? BigInt(seg.size) : seg.size);
    while (
      block_i < sorted_blocks.length &&
      sorted_blocks[block_i].addr < seg_end
    ) {
      const block = sorted_blocks[block_i];
      if (block.addr > addr) {
        sum_squared_free += Number(block.addr - addr) ** 2;
      }
      addr =
        block.addr + (typeof block.addr === "bigint" ? BigInt(block.size) : block.size);
      block_i += 1;
    }
    if (addr < seg_end) {
      sum_squared_free += Number(seg_end - addr) ** 2;
    }
  }
  console.log(sum_squared_free / total_size ** 2);
}

function MemoryView(outer, stack_info, snapshot, device) {
  const svgWrapper = outer
    .append('div')
    .attr('class', 'memory-view-panel')
    .attr('style', 'grid-column: 2; grid-row: 1;');
  
  const svg = svgWrapper
    .append('svg')
    .attr('viewBox', '0 0 200 100')
    .attr('preserveAspectRatio', 'xMinYMin meet');
  const g = svg.append('g');
  const seg_zoom = zoom();
  seg_zoom.on('zoom', (event) => {
    g.attr('transform', event.transform);
  });
  svg.call(seg_zoom);

  const sorted_segments = [];
  const block_map = {};
  for (const seg of snapshot.segments) {
    if (seg.device !== device) {
      continue;
    }
    sorted_segments.push(
      Segment(
        seg.address,
        seg.total_size,
        seg.stream,
        seg.frames || [],
        seg.version,
        seg.user_metadata,
      ),
    );
    for (const b of seg.blocks) {
      if (b.state !== 'active_pending_free' && b.state !== 'active_allocated') {
        continue;
      }
      block_map[b.addr] = Block(
        b.addr,
        b.size,
        b.requested_size,
        b.frames,
        b.state === 'active_pending_free',
        b.version,
        b.user_metadata,
      );
    }
  }
  sorted_segments.sort((x, y) => {
    // Note [Sort BigInt and Number Safely]
    // x.addr and y.addr may be BigInt, so subtracting them directly can cause
    // errors. Use explicit comparison instead to safely handle both BigInt and
    // Number.
    if (x.addr === y.addr) return 0;
    return x.addr < y.addr ? -1 : 1;
  });

  function simulate_memory(idx) {
    // create a copy of segments because we edit size properties below
    const l_segments = sorted_segments.map(x => {
      return {...x};
    });
    const l_block_map = {...block_map};

    function map_segment(merge, seg) {
      let idx = l_segments.findIndex(e => e.addr > seg.addr);
      if (!merge) {
        l_segments.splice(idx, 0, seg);
        return;
      }
      if (idx === -1) {
        idx = l_segments.length;
      }
      l_segments.splice(idx, 0, seg);
      if (idx + 1 < l_segments.length) {
        const next = l_segments[idx + 1];
        // See Note [BigInt and Number Safe Arithmetic]
        const seg_end =
          seg.addr + (typeof seg.addr === "bigint" ? BigInt(seg.size) : seg.size);
        if (seg_end === next.addr && seg.stream === next.stream) {
          seg.size += next.size;
          l_segments.splice(idx + 1, 1);
        }
      }
      if (idx > 0) {
        const prev = l_segments[idx - 1];
        const prev_end =
          prev.addr + (typeof prev.addr === "bigint" ? BigInt(prev.size) : prev.size);
        if (prev_end === seg.addr && prev.stream === seg.stream) {
          prev.size += seg.size;
          l_segments.splice(idx, 1);
        }
      }
    }
    function unmap_segment(merge, seg) {
      if (!merge) {
        l_segments.splice(
          l_segments.findIndex(x => x.addr === seg.addr),
          1,
        );
        return;
      }
      // See Note [BigInt and Number Safe Arithmetic]
      const seg_end =
        seg.addr + (typeof seg.addr === "bigint" ? BigInt(seg.size) : seg.size);
      const idx = l_segments.findIndex( e => {
        const e_end =
          e.addr + (typeof e.addr === "bigint" ? BigInt(e.size) : e.size);
        return e.addr <= seg.addr && seg_end <= e_end;
      });
      const existing = l_segments[idx];
      const existing_end =
        existing.addr + (typeof existing.addr === "bigint" ? BigInt(existing.size) : existing.size);
      if (existing.addr === seg.addr) {
        existing.addr += typeof existing.addr === "bigint" ? BigInt(seg.size) : seg.size;
        existing.size -= seg.size;
        if (existing.size === 0) {
          l_segments.splice(idx, 1);
        }
      } else if (existing_end === seg_end) {
        existing.size -= seg.size;
      } else {
        existing.size = Number(seg.addr - existing.addr);
        seg.addr = seg_end;
        seg.size = Number(existing_end - seg_end);
        l_segments.splice(idx + 1, 0, seg);
      }
    }
    const events = snapshot.device_traces[device];
    for (let i = events.length - 1; i > idx; i--) {
      const event = events[i];
      switch (event.action) {
        case 'free':
          l_block_map[event.addr] = Block(
            event.addr,
            event.size,
            event.size,
            event.frames,
            false,
            event.version,
            event.user_metadata,
          );
          break;
        case 'free_requested':
          l_block_map[event.addr].free_requested = false;
          break;
        case 'free_completed':
          l_block_map[event.addr] = Block(
            event.addr,
            event.size,
            event.size,
            event.frames,
            true,
            event.version,
            event.user_metadata,
          );
          break;
        case 'alloc':
          delete l_block_map[event.addr];
          break;
        case 'segment_free':
        case 'segment_unmap':
          map_segment(
            event.action === 'segment_unmap',
            Segment(
              event.addr,
              event.size,
              event.stream,
              event.frames,
              event.version,
              event.user_metadata,
            ),
          );
          break;
        case 'segment_alloc':
        case 'segment_map':
          unmap_segment(
            event.action === 'segment_map',
            Segment(
              event.addr,
              event.size,
              event.stream,
              event.frames,
              event.version,
              event.user_metadata,
            ),
          );
          break;
        case 'oom':
          break;
        default:
          break;
      }
    }
    const new_blocks = Object.values(l_block_map);
    return [l_segments, new_blocks];
  }

  return {
    draw(idx) {
      const [segments_unsorted, blocks] = simulate_memory(idx);
      g.selectAll('g').remove();

      const segment_d = g.append('g');
      const block_g = g.append('g');
      const block_r = g.append('g');

      segment_d.selectAll('rect').remove();
      block_g.selectAll('rect').remove();
      block_r.selectAll('rect').remove();
      const segments = [...segments_unsorted].sort((x, y) => {
        // See Note [Sort BigInt and Number Safely].
        if (x.size > y.size) return 1;
        if (x.size < y.size) return -1;
        if (x.addr > y.addr) return 1;
        if (x.addr < y.addr) return -1;
        return 0;
      });

      const segments_by_addr = [...segments].sort((x, y) => {
        // See Note [Sort BigInt and Number Safely]
        if (x.addr === y.addr) return 0;
        return x.addr < y.addr ? -1 : 1;
      });

      const max_size = segments.length === 0 ? 0 : segments.at(-1).size;

      const xScale = scaleLinear().domain([0, max_size]).range([0, 200]);
      const padding = xScale.invert(1);

      let cur_row = 0;
      let cur_row_size = 0;
      for (const seg of segments) {
        seg.occupied = 0;
        seg.internal_free = 0;
        if (cur_row_size + seg.size > max_size) {
          cur_row_size = 0;
          cur_row += 1;
        }
        seg.offset = cur_row_size;
        seg.row = cur_row;
        cur_row_size += seg.size + padding;
      }

      const num_rows = cur_row + 1;

      const yScale = scaleLinear().domain([0, num_rows]).range([0, 100]);

      const segments_selection = segment_d
        .selectAll('rect')
        .data(segments)
        .enter()
        .append('rect')
        .attr('x', x => xScale(x.offset))
        .attr('y', x => yScale(x.row))
        .attr('width', x => xScale(x.size))
        .attr('height', yScale(4 / 5))
        .attr('stroke', '#3d4f6f')
        .attr('stroke-width', '1')
        .attr('vector-effect', 'non-scaling-stroke')
        .attr('fill', '#1a2233')
        .attr('rx', '2');

      stack_info.register(
        segments_selection,
        d => {
          addStroke(d);
          const t = d.datum();
          const free = t.size - t.occupied;
          let internal = '';
          if (t.internal_free > 0) {
            internal = ` (${(t.internal_free / free) * 100}% internal)`;
          }
          const user_metadata_str = format_user_metadata(t.user_metadata);
          const frames_str = format_frames(t.frames);
          return (
            `s${t.addr.toString(16)}_${t.version}: segment ${formatSize(
              t.size,
            )} allocated, ` +
            `${formatSize(free)} free${internal} (stream ${
              t.stream
            })\n` +
            (user_metadata_str ? user_metadata_str + '\n' : '') +
            frames_str
          );
        },
        d => {
          d.attr('stroke', '#3d4f6f')
            .attr('stroke-width', '1')
            .attr('vector-effect', 'non-scaling-stroke');
        },
      );

      function find_segment(addr) {
        let left = 0;
        let right = segments_by_addr.length - 1;
        while (left <= right) {
          const mid = Math.floor((left + right) / 2);
          const seg = segments_by_addr[mid];
          // See Note [BigInt and Number Safe Arithmetic]
          const seg_end =
            seg.addr + (typeof seg.addr === "bigint" ? BigInt(seg.size) : seg.size);
          if (addr < seg.addr) {
            right = mid - 1;
          } else if (addr >= seg_end) {
            left = mid + 1;
          } else {
            return seg;
          }
        }
        return null;
      }

      for (const b of blocks) {
        b.segment = find_segment(b.addr);
        b.segment.occupied += b.requested_size;
        b.segment.internal_free += b.size - b.requested_size;
      }

      const block_selection = block_g
        .selectAll('rect')
        .data(blocks)
        .enter()
        .append('rect')
        .attr('x', x => xScale(x.segment.offset + Number(x.addr - x.segment.addr)))
        .attr('y', x => yScale(x.segment.row))
        .attr('width', x => xScale(x.requested_size))
        .attr('height', yScale(4 / 5))
        .attr('fill', (x, _i) =>
          x.free_requested
            ? '#ef4444'
            : schemeTableau10[
                Math.abs(hashCode(x.addr)) % schemeTableau10.length
              ],
        )
        .attr('rx', '1');

      stack_info.register(
        block_selection,
        d => {
          addStroke(d);
          const t = d.datum();
          let requested = '';
          if (t.free_requested) {
            requested = ' (block freed but waiting due to record_stream)';
          }
          const user_metadata_str = format_user_metadata(t.user_metadata);
          const frames_str = format_frames(t.frames);
          return (
            `b${t.addr.toString(16)}_${t.version} ` +
            `${formatSize(t.requested_size)} allocation${requested} (stream ${
              t.segment.stream
            })\n` +
            (user_metadata_str ? user_metadata_str + '\n' : '') +
            frames_str
          );
        },
        removeStroke,
      );

      const free_selection = block_r
        .selectAll('rect')
        .data(blocks)
        .enter()
        .append('rect')
        .attr('x', x =>
          xScale(
            x.segment.offset + Number(x.addr - x.segment.addr) + x.requested_size,
          ),
        )
        .attr('y', x => yScale(x.segment.row))
        .attr('width', x => xScale(x.size - x.requested_size))
        .attr('height', yScale(4 / 5))
        .attr('fill', (_x, _i) => '#f87171')
        .attr('opacity', 0.7);

      stack_info.register(
        free_selection,
        d => {
          addStroke(d);
          const t = d.datum();
          const user_metadata_str = format_user_metadata(t.user_metadata);
          const frames_str = format_frames(t.frames);
          return (
            `Free space lost due to rounding ${formatSize(
              t.size - t.requested_size,
            )}` +
            ` (stream ${t.segment.stream})\n` +
            (user_metadata_str ? user_metadata_str + '\n' : '') +
            frames_str
          );
        },
        removeStroke,
      );

      const reserved = segments.reduce((x, y) => x + y.size, 0);
      const allocated = blocks.reduce((x, y) => x + y.requested_size, 0);
      return [reserved, allocated];
    },
  };
}

function StackInfo(outer) {
  const stack_wrapper = outer
    .append('div')
    .attr('class', 'stack-info-panel')
    .attr('style', 'grid-column: 1 / 3; grid-row: 2;');
  
  // Add color legend
  const legend = stack_wrapper.append('div').attr('class', 'stack-legend');
  legend.html(`
    <div class="stack-legend-item"><div class="stack-legend-dot" style="background: #38bdf8"></div><span>C++/CUDA</span></div>
    <div class="stack-legend-item"><div class="stack-legend-dot" style="background: #4ade80"></div><span>User Code</span></div>
    <div class="stack-legend-item"><div class="stack-legend-dot" style="background: #fb923c"></div><span>site-packages</span></div>
    <div class="stack-legend-item"><div class="stack-legend-dot" style="background: #e879f9"></div><span>run.runfiles</span></div>
  `);
  
  const stack_trace = stack_wrapper.append('pre');
  
  let selected = {
    enter: () => {
      stack_trace.html('');
    },
    leave: () => {},
  };
  return {
    register(dom, enter, leave = _e => {}, select = _e => {}) {
      dom
        .on('mouseover', function(event) {
          selected.leave();
          stack_trace.html(enter(d3.select(event.target)));
        })
        .on('mousedown', function(event) {
          const obj = d3.select(event.target);
          selected = {
            enter: () => stack_trace.html(enter(obj)),
            leave: () => leave(obj),
          };
          select(obj);
        })
        .on('mouseleave', function(event) {
          leave(d3.select(event.target));
          selected.enter();
        });
    },
    highlight(enter, leave = () => {}) {
      selected = {enter: () => stack_trace.html(enter()), leave};
      selected.enter();
    },
  };
}

function create_segment_view(dst, snapshot, device) {
  const outer = dst
    .append('div')
    .attr('class', 'view-container');

  const events = snapshot.device_traces[device];
  const stack_info = StackInfo(outer);
  const memory_view = MemoryView(outer, stack_info, snapshot, device);
  const event_selector = EventSelector(outer, events, stack_info, memory_view);

  window.requestAnimationFrame(function () {
    event_selector.select(events.length > 0 ? events.length - 1 : null);
  });
}

function annotate_snapshot(snapshot) {
  snapshot.segment_version = version_space();
  snapshot.block_version = version_space();
  snapshot.categories = [];
  const empty_list = [];
  let next_stream = 1;
  const stream_names = {0: 0};
  function stream_name(s) {
    if (!(s in stream_names)) {
      stream_names[s] = next_stream++;
    }
    return stream_names[s];
  }
  const new_traces = [];
  for (const device_trace of snapshot.device_traces) {
    const new_trace = [];
    new_traces.push(new_trace);
    for (const t of device_trace) {
      if (!('frames' in t)) {
        t.frames = empty_list;
      }
      // set unique version for each time an address is used
      // so that ctrl-f can be used to search for the beginning
      // and end of allocations and segments
      t.stream = stream_name(t.stream);
      switch (t.action) {
        case 'free_completed':
          t.version = snapshot.block_version(t.addr, true);
          if (new_trace.length > 0) {
            // elide free_requested/free_completed into a single event
            const prev = new_trace.at(-1);
            if (prev.action === 'free_requested' && prev.addr === t.addr) {
              prev.action = 'free';
              continue;
            }
          }
          break;
        case 'free_requested':
        case 'alloc':
          t.version = snapshot.block_version(t.addr, false);
          break;
        case 'segment_free':
        case 'segment_unmap':
          t.version = snapshot.segment_version(t.addr, true);
          break;
        case 'segment_alloc':
        case 'segment_map':
          t.version = snapshot.segment_version(t.addr, false);
          break;
        default:
          break;
      }
      if ('category' in t && !snapshot.categories.includes(t.category)) {
        snapshot.categories.push(t.category);
      }
      t.idx = new_trace.length;
      new_trace.push(t);
    }
  }
  snapshot.device_traces = new_traces;
  // if every event was on the default stream, we elide stream printing
  if (next_stream == 1) {
    for (const device_trace of snapshot.device_traces) {
      for (const t of device_trace) {
        t.stream = null;
      }
    }
  }

  for (const seg of snapshot.segments) {
    seg.stream = stream_name(seg.stream);
    seg.version = snapshot.segment_version(seg.address, false);
    let addr = seg.address;
    for (const b of seg.blocks) {
      b.addr = addr;
      if (!('frames' in b)) {
        // legacy format where 'requested_size' may be missing
        // and frames might be in history rather than directly on block
        if ('history' in b) {
          b.frames = b.history[0].frames || empty_list;
          b.requested_size = b.requested_size || b.history[0].real_size;
        } else {
          b.frames = empty_list;
          b.requested_size = b.requested_size || b.size;
        }
      }
      b.version = snapshot.block_version(b.addr, false);
      // Note [BigInt and Number Safe Arithmetic]
      // Device pointer addresses may be represented as either Number or BigInt.
      // Use explicit conversions to perform arithmetic safely and avoid mixing
      // BigInt and Number types, which would otherwise trigger JS type errors.
      addr += typeof addr === "bigint" ? BigInt(b.size) : b.size;
    }
  }

  if (
    snapshot.categories.length > 0 &&
    !snapshot.categories.includes('unknown')
  ) {
    snapshot.categores.push('unknown');
  }
}

function elideRepeats(frames) {
  const result = [];
  const length = frames.length;
  for (let i = 0; i < length; ) {
    let j = i + 1;
    const f = frames[i];
    while (j < length && f === frames[j]) {
      j++;
    }
    switch (j - i) {
      case 1:
        result.push(f);
        break;
      case 2:
        result.push(f, f);
        break;
      default:
        result.push(f, `<repeats ${j - i - 1} times>`);
        break;
    }
    i = j;
  }
  return result;
}
function frameFilter({name, filename}) {
  const omitFunctions = [
    'unwind::unwind',
    'CapturedTraceback::gather',
    'gather_with_cpp',
    '_start',
    '__libc_start_main',
    'PyEval_',
    'PyObject_',
    'PyFunction_',
  ];

  const omitFilenames = [
    'core/boxing',
    '/Register',
    '/Redispatch',
    'pythonrun.c',
    'Modules/main.c',
    'Objects/call.c',
    'Objects/methodobject.c',
    'pycore_ceval.h',
    'ceval.c',
    'cpython/abstract.h',
  ];

  for (const of of omitFunctions) {
    if (name.includes(of)) {
      return false;
    }
  }

  for (const of of omitFilenames) {
    if (filename.includes(of)) {
      return false;
    }
  }

  return true;
}

function format_user_metadata(user_metadata) {
  if (!user_metadata) {
    return '';
  }
  // Handle string metadata
  if (typeof user_metadata === 'string') {
    return `User Metadata:\n  ${user_metadata}`;
  }
  // Handle object metadata
  if (typeof user_metadata === 'object' && Object.keys(user_metadata).length === 0) {
    return '';
  }
  const metadata_lines = Object.entries(user_metadata)
    .map(([key, value]) => `  ${key}: ${value}`);
  return 'User Metadata:\n' + metadata_lines.join('\n');
}

// Frame type classification
const FRAME_TYPE = {
  USER: 'user',           // User code (green)
  SITE_PACKAGES: 'site',  // site-packages (yellow/amber)
  RUNFILES: 'runfiles',   // run.runfiles (purple)
  CPP_CUDA: 'cpp'         // C++/CUDA (cyan/blue)
};

// Colors for different frame types
const FRAME_COLORS = {
  user: '#4ade80',       // Green - user code
  site: '#fb923c',       // Orange - site-packages
  runfiles: '#e879f9',   // Magenta/Pink - run.runfiles
  cpp: '#38bdf8',        // Sky blue - C++/CUDA
  muted: '#6b7280'       // Gray - truncation messages
};

// Classify a frame into its type
function classifyFrame(frame) {
  const filename = frame.filename || '';
  
  // Check for C++/CUDA first (highest priority for coloring)
  const cppExtensions = ['.cc', '.cpp', '.cxx', '.c', '.h', '.hpp', '.hxx', '.cu', '.cuh'];
  for (const ext of cppExtensions) {
    if (filename.endsWith(ext)) {
      return FRAME_TYPE.CPP_CUDA;
    }
  }
  // Also check for typical C++/CUDA paths
  if (!filename.endsWith('.py') && !filename.endsWith('.pyx') && 
      (filename.includes('/aten/') || filename.includes('/c10/') || 
       filename.includes('/torch/csrc/') || filename.includes('/cuda/') ||
       filename.includes('/cuDNN/') || filename.includes('/nccl/'))) {
    return FRAME_TYPE.CPP_CUDA;
  }

  
  // Check for site-packages
  if (filename.includes('site-packages')) {
    return FRAME_TYPE.SITE_PACKAGES;
  }
  

  // Check for run.runfiles
  if (filename.includes('run.runfiles')) {
    return FRAME_TYPE.RUNFILES;
  }

  // Default to user code
  return FRAME_TYPE.USER;
}

// Abbreviate paths containing "site-packages" or "run.runfiles" to "[...]/..."
function abbreviatePath(path) {
  // Check for site-packages
  const sitePackagesIdx = path.indexOf('site-packages');
  if (sitePackagesIdx !== -1) {
    return '[...]/' + path.substring(sitePackagesIdx);
  }
  // Check for run.runfiles
  const runfilesIdx = path.indexOf('run.runfiles');
  if (runfilesIdx !== -1) {
    return '[...]/' + path.substring(runfilesIdx);
  }
  return path;
}

// Escape HTML special characters
function escapeHtml(text) {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function format_frames(frames) {
  if (frames.length === 0) {
    return (
      `This block has no frames. Potential causes:\n` +
      `1) This block was allocated before _record_memory_history was enabled.\n` +
      `2) The context or stacks passed to _record_memory_history does not include this block. Consider changing context to 'state', 'alloc', or 'all', or changing stacks to 'all'.\n` +
      `3) This event occurred during backward, which has no python frames, and memory history did not include C++ frames. Use stacks='all' to record both C++ and python frames.`
    );
  }
  
  // Filter frames first
  const filtered_frames = frames.filter(frameFilter);
  
  // Classify all frames
  const classified_frames = filtered_frames.map(f => ({
    frame: f,
    type: classifyFrame(f)
  }));
  
  // Separate C++/CUDA frames from others
  const cpp_frames = classified_frames.filter(cf => cf.type === FRAME_TYPE.CPP_CUDA);
  const other_frames = classified_frames.filter(cf => cf.type !== FRAME_TYPE.CPP_CUDA);
  
  // Keep only top 3 C++/CUDA frames
  const limited_cpp_frames = cpp_frames.slice(0, 3);
  const cpp_truncated = cpp_frames.length > 3;
  
  // Combine: C++/CUDA frames first (on top), then others
  const final_frames = [...limited_cpp_frames, ...other_frames];
  
  const frame_strings = final_frames.map(({frame: f, type}) => {
      const color = FRAME_COLORS[type];
      const abbreviated_filename = abbreviatePath(f.filename);
      const main_line = escapeHtml(`${abbreviated_filename}:${f.line}:${f.name}`);
      let frame_str = `<span style="color: ${color}">${main_line}</span>`;

      // Add FX debug information if available
      if (f.fx_node_op || f.fx_node_name || f.fx_node_target) {
        const fx_parts = [];
        if (f.fx_node_name) fx_parts.push(`node=${f.fx_node_name}`);
        if (f.fx_node_op) fx_parts.push(`op=${f.fx_node_op}`);
        if (f.fx_node_target) fx_parts.push(`target=${f.fx_node_target}`);
        frame_str += `\n<span style="color: #8b949e">    >> FX: ${escapeHtml(fx_parts.join(', '))}</span>`;
      }

      if (f.fx_original_trace) {
        frame_str += `\n<span style="color: #8b949e">    >> Original Model Code:</span>`;
        const original_lines = f.fx_original_trace.trim().split('\n');
        for (const line of original_lines) {
          frame_str += `\n<span style="color: #8b949e">       ${escapeHtml(line)}</span>`;
        }
      }

      return frame_str;
    });
  
  // Add note if C++/CUDA frames were truncated
  if (cpp_truncated) {
    frame_strings.splice(3, 0, `<span style="color: ${FRAME_COLORS.muted}">[... ${cpp_frames.length - 3} more C++/CUDA frames omitted ...]</span>`);
  }
  
  return elideRepeats(frame_strings).join('\n');
}

function process_alloc_data(snapshot, device, plot_segments, max_entries) {
  const elements = [];
  const initially_allocated = [];
  const actions = [];
  const addr_to_alloc = {};

  const alloc = plot_segments ? 'segment_alloc' : 'alloc';
  const [free, free_completed] = plot_segments
    ? ['segment_free', 'segment_free']
    : ['free', 'free_completed'];
  for (const e of snapshot.device_traces[device]) {
    switch (e.action) {
      case alloc:
        elements.push(e);
        addr_to_alloc[e.addr] = elements.length - 1;
        actions.push(elements.length - 1);
        break;
      case free:
      case free_completed:
        if (e.addr in addr_to_alloc) {
          actions.push(addr_to_alloc[e.addr]);
          delete addr_to_alloc[e.addr];
        } else {
          elements.push(e);
          initially_allocated.push(elements.length - 1);
          actions.push(elements.length - 1);
        }
        break;
      default:
        break;
    }
  }
  for (const seg of snapshot.segments) {
    if (seg.device !== device) {
      continue;
    }
    if (plot_segments) {
      if (!(seg.address in addr_to_alloc)) {
        const element = {
          action: 'alloc',
          addr: seg.address,
          size: seg.total_size,
          frames: [],
          stream: seg.stream,
          version: seg.version,
        };
        elements.push(element);
        initially_allocated.push(elements.length - 1);
      }
    } else {
      for (const b of seg.blocks) {
        if (b.state === 'active_allocated' && !(b.addr in addr_to_alloc)) {
          const element = {
            action: 'alloc',
            addr: b.addr,
            size: b.requested_size,
            frames: b.frames,
            stream: seg.stream,
            version: b.version,
          };
          elements.push(element);
          initially_allocated.push(elements.length - 1);
        }
      }
    }
  }
  initially_allocated.reverse();
  // if there are no actions, the graph will be blank,
  // but if there are existing allocations we do not want to hide them
  // by having just one allocate action it will show a flat graph with all segments
  if (actions.length === 0 && initially_allocated.length > 0) {
    actions.push(initially_allocated.pop());
  }

  const current = [];
  const current_data = [];
  const data = [];
  let max_size = 0;

  let total_mem = 0;
  let total_summarized_mem = 0;
  let timestep = 0;

  const max_at_time = [];

  const summarized_mem = {
    elem: 'summarized',
    timesteps: [],
    offsets: [total_mem],
    size: [],
    color: 0,
  };
  const summarized_elems = {};

  function advance(n) {
    summarized_mem.timesteps.push(timestep);
    summarized_mem.offsets.push(total_mem);
    summarized_mem.size.push(total_summarized_mem);
    timestep += n;
    for (let i = 0; i < n; i++) {
      max_at_time.push(total_mem + total_summarized_mem);
    }
  }

  const sizes = elements
    .map((x, i) => [x.size, i])
    .sort(([x, _xi], [y, _yi]) => y - x);

  const draw_elem = {};
  for (const [_s, e] of sizes.slice(0, max_entries)) {
    draw_elem[e] = true;
  }

  function add_allocation(elem) {
    const element_obj = elements[elem];
    const size = element_obj.size;
    current.push(elem);
    let color = elem;
    if (snapshot.categories.length > 0) {
      color = snapshot.categories.indexOf(element_obj.category || 'unknown');
    }
    const e = {
      elem,
      timesteps: [timestep],
      offsets: [total_mem],
      size,
      color,
    };
    current_data.push(e);
    data.push(e);
    total_mem += size;
    element_obj.max_allocated_mem = total_mem + total_summarized_mem;
  }

  for (const elem of initially_allocated) {
    if (elem in draw_elem) {
      add_allocation(elem);
    } else {
      total_summarized_mem += elements[elem].size;
      summarized_elems[elem] = true;
    }
  }

  for (const elem of actions) {
    const size = elements[elem].size;
    if (!(elem in draw_elem)) {
      if (elem in summarized_elems) {
        advance(1);
        total_summarized_mem -= size;
        summarized_elems[elem] = null;
      } else {
        total_summarized_mem += size;
        summarized_elems[elem] = true;
        advance(1);
      }
      continue;
    }
    const idx = current.findLastIndex(x => x === elem);
    // first time we see an action we add it
    // second time we remove it
    if (idx === -1) {
      add_allocation(elem);
      advance(1);
    } else {
      advance(1);
      const removed = current_data[idx];
      removed.timesteps.push(timestep);
      removed.offsets.push(removed.offsets.at(-1));
      current.splice(idx, 1);
      current_data.splice(idx, 1);

      if (idx < current.length) {
        for (let j = idx; j < current.length; j++) {
          const e = current_data[j];
          e.timesteps.push(timestep);
          e.offsets.push(e.offsets.at(-1));
          e.timesteps.push(timestep + 3);
          e.offsets.push(e.offsets.at(-1) - size);
        }
        advance(3);
      }
      total_mem -= size;
    }
    max_size = Math.max(total_mem + total_summarized_mem, max_size);
  }

  for (const elem of current_data) {
    elem.timesteps.push(timestep);
    elem.offsets.push(elem.offsets.at(-1));
  }
  data.push(summarized_mem);

  return {
    max_size,
    allocations_over_time: data,
    max_at_time,
    summarized_mem,
    elements_length: elements.length,
    context_for_id: id => {
      const elem = elements[id];
      let text = `Addr: ${escapeHtml(formatAddr(elem))}`;
      text = `${text}, Size: ${escapeHtml(formatSize(elem.size))} allocation`;
      text = `${text}, Total memory used after allocation: ${escapeHtml(formatSize(
        elem.max_allocated_mem,
      ))}`;
      const context = elem?.compile_context ?? 'None';
      text = `${text}, Compile context: ${escapeHtml(context)}`;
      if (elem.stream !== null) {
        text = `${text}, stream ${elem.stream}`;
      }
      if (elem.time_us !== undefined && elem.time_us !== null) {
        var d = new Date(elem.time_us / 1000);
        text = `${text}, timestamp ${escapeHtml(d.toString())}`;
      }
      if (!elem.action.includes('alloc')) {
        text = `${text}\nalloc not recorded, stack trace for free:`;
      }
      const user_metadata_str = format_user_metadata(elem.user_metadata);
      if (user_metadata_str) {
        text = `${text}\n${escapeHtml(user_metadata_str)}`;
      }
      text = `${text}\n${format_frames(elem.frames)}`;
      return text;
    },
  };
}

function MemoryPlot(
  svg,
  data,
  left_pad,
  width,
  height,
  colors = schemeTableau10,
) {
  function format_points(d) {
    const size = d.size;
    const xs = d.timesteps.map(t => xscale(t));
    const bottom = d.offsets.map(t => yscale(t));
    const m = Array.isArray(size)
      ? (t, i) => yscale(t + size[i])
      : t => yscale(t + size);
    const top = d.offsets.map(m);
    const p0 = xs.map((x, i) => `${x},${bottom[i]}`);
    const p1 = xs.map((x, i) => `${x},${top[i]}`).reverse();
    return `${p0.join(' ')} ${p1.join(' ')}`;
  }

  const max_timestep = data.max_at_time.length;
  const max_size = data.max_size;

  const plot_width = width - left_pad;
  const plot_height = height;

  const yscale = scaleLinear().domain([0, max_size]).range([plot_height, 0]);
  const yaxis = axisLeft(yscale).tickFormat(d3.format('.3s')).tickSize(-plot_width);
  const xscale = scaleLinear().domain([0, max_timestep]).range([0, plot_width]);
  const plot_coordinate_space = svg
    .append('g')
    .attr('transform', `translate(${left_pad}, ${0})`);
  const plot_outer = plot_coordinate_space.append('g');

  function view_rect(a) {
    return a
      .append('rect')
      .attr('x', 0)
      .attr('y', 0)
      .attr('width', plot_width)
      .attr('height', plot_height)
      .attr('fill', '#131922');
  }

  view_rect(plot_outer);

  const cp = svg.append('clipPath').attr('id', 'clip');
  view_rect(cp);
  plot_outer.attr('clip-path', 'url(#clip)');

  const zoom_group = plot_outer.append('g');
  const scrub_group = zoom_group.append('g');

  const plot = scrub_group
    .selectAll('polygon')
    .data(data.allocations_over_time)
    .enter()
    .append('polygon')
    .attr('points', format_points)
    .attr('fill', d => colors[d.color % colors.length]);

  const axis = plot_coordinate_space.append('g').call(yaxis);
  axis.selectAll('text').attr('fill', '#8b949e').attr('font-family', "'JetBrains Mono', monospace").attr('font-size', '11px');
  axis.selectAll('line').attr('stroke', 'rgba(45, 58, 79, 0.5)').attr('stroke-dasharray', '2,4');
  axis.select('.domain').attr('stroke', '#2d3a4f');

  function handleZoom(event) {
    const t = event.transform;
    zoom_group.attr('transform', t);
    axis.call(yaxis.scale(event.transform.rescaleY(yscale)));
    axis.selectAll('text').attr('fill', '#8b949e').attr('font-family', "'JetBrains Mono', monospace").attr('font-size', '11px');
    axis.selectAll('line').attr('stroke', 'rgba(45, 58, 79, 0.5)').attr('stroke-dasharray', '2,4');
    axis.select('.domain').attr('stroke', '#2d3a4f');
  }

  const thezoom = zoom().on('zoom', handleZoom);
  plot_outer.call(thezoom);

  return {
    select_window: (stepbegin, stepend, max) => {
      const begin = xscale(stepbegin);
      const size = xscale(stepend) - xscale(stepbegin);
      const scale = plot_width / size;
      const translate = -begin;
      const yscale = max_size / max;
      scrub_group.attr(
        'transform',
        `scale(${scale / yscale}, 1) translate(${translate}, 0)`,
      );
      plot_outer.call(
        thezoom.transform,
        zoomIdentity
          .scale(yscale)
          .translate(0, -(plot_height - plot_height / yscale)),
      );
    },
    set_delegate: delegate => {
      plot
        .on('mouseover', function (_e, _d) {
          delegate.set_selected(d3.select(this));
        })
        .on('mousedown', function (_e, _d) {
          delegate.default_selected = d3.select(this);
        })
        .on('mouseleave', function (_e, _d) {
          delegate.set_selected(delegate.default_selected);
        });
    },
  };
}

function ContextViewer(text, data) {
  let current_selected = null;

  return {
    default_selected: null,
    set_selected: d => {
      if (current_selected !== null) {
        current_selected.attr('stroke', null).attr('stroke-width', null);
      }
      if (d === null) {
        text.html('Hover over allocations to see details...');
      } else {
        const dd = d.datum();
        if (dd.elem === 'summarized') {
          text.html(
            'Small tensors that were not plotted to cut down on render time.\n' +
              'Use the detail slider above to see smaller allocations.',
          );
        } else {
          text.html(`${dd.elem} ${data.context_for_id(dd.elem)}`);
        }
        d.attr('stroke', '#fbbf24')
          .attr('stroke-width', 2)
          .attr('vector-effect', 'non-scaling-stroke');
      }
      current_selected = d;
    },
  };
}

function MiniMap(mini_svg, plot, data, left_pad, width, height = 70) {
  const max_at_time = data.max_at_time;
  const plot_width = width - left_pad;
  const yscale = scaleLinear().domain([0, data.max_size]).range([height, 0]);
  const minixscale = scaleLinear()
    .domain([0, max_at_time.length])
    .range([left_pad, width]);

  const mini_points = [
    [max_at_time.length, 0],
    [0, 0],
  ];

  for (const [i, m] of max_at_time.entries()) {
    const [_lastx, lasty] = mini_points[mini_points.length - 1];
    if (m !== lasty) {
      mini_points.push([i, lasty]);
      mini_points.push([i, m]);
    } else if (i === max_at_time.length - 1) {
      mini_points.push([i, m]);
    }
  }

  let points = mini_points.map(([t, o]) => `${minixscale(t)}, ${yscale(o)}`);
  points = points.join(' ');
  
  // Add gradient for minimap
  const defs = mini_svg.append('defs');
  const gradient = defs.append('linearGradient')
    .attr('id', 'minimap-gradient')
    .attr('x1', '0%')
    .attr('y1', '0%')
    .attr('x2', '0%')
    .attr('y2', '100%');
  gradient.append('stop').attr('offset', '0%').attr('stop-color', '#60a5fa');
  gradient.append('stop').attr('offset', '100%').attr('stop-color', '#3b82f6').attr('stop-opacity', 0.6);

  mini_svg
    .append('polygon')
    .attr('points', points)
    .attr('fill', 'url(#minimap-gradient)');

  const xscale = scaleLinear()
    .domain([0, max_at_time.length])
    .range([0, plot_width]);

  const brush = brushX();
  brush.extent([
    [left_pad, 0],
    [width, height],
  ]);
  brush.on('brush', function (event) {
    if (!event.selection) return;
    const [begin, end] = event.selection.map(x => x - left_pad);

    const stepbegin = Math.floor(xscale.invert(begin));
    const stepend = Math.floor(xscale.invert(end));
    let max = 0;
    for (let i = stepbegin; i < stepend; i++) {
      max = Math.max(max, max_at_time[i]);
    }
    plot.select_window(stepbegin, stepend, max);
  });
  mini_svg.call(brush);
  return {};
}

function Legend(plot_svg, categories) {
  const xstart = 100;
  const ystart = 10;
  
  // Background for legend
  plot_svg
    .append('rect')
    .attr('x', xstart - 8)
    .attr('y', ystart - 6)
    .attr('width', 120)
    .attr('height', categories.length * 18 + 8)
    .attr('fill', '#1a2233')
    .attr('rx', 6)
    .attr('stroke', '#2d3a4f')
    .attr('stroke-width', 1);

  plot_svg
    .append('g')
    .selectAll('rect')
    .data(categories)
    .enter()
    .append('rect')
    .attr('x', (c, i) => xstart)
    .attr('y', (c, i) => ystart + i * 18)
    .attr('width', 12)
    .attr('height', 12)
    .attr('rx', 2)
    .attr('fill', (c, i) => schemeTableau10[i % schemeTableau10.length]);
  plot_svg
    .append('g')
    .selectAll('text')
    .data(categories)
    .enter()
    .append('text')
    .attr('x', (c, i) => xstart + 20)
    .attr('y', (c, i) => ystart + i * 18 + 10)
    .attr('font-family', "'Outfit', sans-serif")
    .attr('font-size', 11)
    .attr('fill', '#e6edf3')
    .text(c => c);
  return {};
}

function create_trace_view(
  dst,
  snapshot,
  device,
  plot_segments = false,
  max_entries = 15000,
) {
  const left_pad = 70;
  const data = process_alloc_data(snapshot, device, plot_segments, max_entries);
  dst.selectAll('svg').remove();
  dst.selectAll('div').remove();

  max_entries = Math.min(max_entries, data.elements_length);
  const controls = dst.append('div').attr('style', 'padding: 16px 24px 0; display: flex; align-items: center; gap: 12px;');
  controls.append('span').attr('class', 'control-label').text('Detail Level');
  controls.append('input')
    .attr('type', 'range')
    .attr('min', 0)
    .attr('max', data.elements_length)
    .attr('value', max_entries)
    .on('change', function () {
      create_trace_view(dst, snapshot, device, plot_segments, this.value);
    });
  controls.append('label').text(
    `${max_entries.toLocaleString()} of ${data.elements_length.toLocaleString()} entries`,
  );

  const grid_container = dst
    .append('div')
    .attr('class', 'trace-view-container');

  const plot_svg = grid_container
    .append('svg')
    .attr('display', 'block')
    .attr('viewBox', '0 0 1024 576')
    .attr('preserveAspectRatio', 'none')
    .attr('style', 'grid-column: 1; grid-row: 1; width: 100%; height: 100%;');

  const plot = MemoryPlot(plot_svg, data, left_pad, 1024, 576);

  if (snapshot.categories.length !== 0) {
    Legend(plot_svg.append('g'), snapshot.categories);
  }

  const mini_svg = grid_container
    .append('svg')
    .attr('display', 'block')
    .attr('viewBox', '0 0 1024 60')
    .attr('preserveAspectRatio', 'none')
    .attr('style', 'grid-column: 1; grid-row: 2; width: 100%; height: 100%;');

  MiniMap(mini_svg, plot, data, left_pad, 1024);
  const context_div = grid_container
    .append('div')
    .attr('style', 'grid-column: 1; grid-row: 3;');
  const delegate = ContextViewer(context_div.append('pre').text('Hover over allocations to see details...'), data);
  plot.set_delegate(delegate);
}

function create_settings_view(dst, snapshot, device) {
  dst.selectAll('svg').remove();
  dst.selectAll('div').remove();
  const settings_div = dst.append('div')
    .attr('style', 'padding: 24px; max-width: 800px;');
  
  settings_div.append('h2')
    .attr('style', 'margin: 0 0 16px; font-size: 20px; font-weight: 600; color: var(--text-primary);')
    .text('Allocator Settings');

  const contentBox = settings_div.append('div')
    .attr('style', 'background: var(--bg-secondary); border: 1px solid var(--border-color); border-radius: 12px; padding: 20px;');

  // Check if allocator_settings exists in snapshot
  if ('allocator_settings' in snapshot) {
    contentBox
      .append('pre')
      .attr('style', 'margin: 0; font-family: var(--font-mono); font-size: 13px; line-height: 1.8; color: var(--text-secondary);')
      .text(JSON.stringify(snapshot.allocator_settings, null, 2));
  } else {
    contentBox.append('p')
      .attr('style', 'margin: 0; color: var(--text-muted);')
      .text('No allocator settings found in this snapshot.');
  }
}

function unpickle(buffer) {
  try {
    const decoder = new TextDecoder();
    const jsonString = decoder.decode(new Uint8Array(buffer));
    const data = JSON.parse(jsonString);

    return data;
  } catch (e) {
    console.log('Failed to decode the data as JSON, fall back to pickle', e);
  }
  return unpickleData(buffer);
}

function unpickleData(buffer) {
  const bytebuffer = new Uint8Array(buffer);
  const decoder = new TextDecoder();

  const stack = [];
  const marks = [];
  const memo = [];
  let offset = 0;
  let memo_id = 0;

  const APPENDS = 'e'.charCodeAt(0);
  const BINGET = 'h'.charCodeAt(0);
  const BININT = 'J'.charCodeAt(0);
  const BININT1 = 'K'.charCodeAt(0);
  const BININT2 = 'M'.charCodeAt(0);
  const EMPTY_DICT = '}'.charCodeAt(0);
  const EMPTY_LIST = ']'.charCodeAt(0);
  const FRAME = 0x95;
  const LONG1 = 0x8a;
  const LONG_BINGET = 'j'.charCodeAt(0);
  const MARK = '('.charCodeAt(0);
  const MEMOIZE = 0x94;
  const PROTO = 0x80;
  const SETITEMS = 'u'.charCodeAt(0);
  const SHORT_BINUNICODE = 0x8c;
  const STOP = '.'.charCodeAt(0);
  const TUPLE2 = 0x86;
  const APPEND = 'a'.charCodeAt(0);
  const NEWFALSE = 0x89;
  const BINPUT = 'q'.charCodeAt(0);
  const BINUNICODE = 'X'.charCodeAt(0);
  const EMPTY_TUPLE = ')'.charCodeAt(0);
  const NEWTRUE = 0x88;
  const NONE = 'N'.charCodeAt(0);
  const BINFLOAT = 'G'.charCodeAt(0);
  const TUPLE = 't'.charCodeAt(0);
  const TUPLE1 = 0x85;
  const TUPLE3 = 0x87;
  // untested
  const LONG_BINPUT = 'r'.charCodeAt(0);
  const LIST = 'l'.charCodeAt(0);
  const DICT = 'd'.charCodeAt(0);
  const SETITEM = 's'.charCodeAt(0);

  const scratch_buffer = new ArrayBuffer(8);
  const scratch_bytes = new Uint8Array(scratch_buffer);
  const big = new BigInt64Array(scratch_buffer);
  const float64 = new Float64Array(scratch_buffer);

  function read_uint4() {
    const n =
      bytebuffer[offset] +
      bytebuffer[offset + 1] * 256 +
      bytebuffer[offset + 2] * 65536 +
      bytebuffer[offset + 3] * 16777216;
    offset += 4;
    return n;
  }
  function setitems(d, mark) {
    for (let i = mark; i < stack.length; i += 2) {
      d[stack[i]] = stack[i + 1];
    }
    stack.splice(mark, Infinity);
  }

  while (true) {
    const opcode = bytebuffer[offset++];
    switch (opcode) {
      case PROTO:
        {
          const version = bytebuffer[offset++];
          if (version < 2 || version > 4) {
            throw new Error(`Unhandled version ${version}`);
          }
        }
        break;
      case APPEND:
        {
          const v = stack.pop();
          stack.at(-1).push(v);
        }
        break;
      case APPENDS:
        {
          const mark = marks.pop();
          const arr = stack[mark - 1];
          arr.push(...stack.splice(mark, Infinity));
        }
        break;
      case LIST:
      case TUPLE:
        {
          const mark = marks.pop();
          stack.push([...stack.splice(mark, Infinity)]);
        }
        break;
      case NEWFALSE:
        stack.push(false);
        break;
      case NEWTRUE:
        stack.push(true);
        break;
      case NONE:
        stack.push(null);
        break;
      case BINGET:
        stack.push(memo[bytebuffer[offset++]]);
        break;
      case BININT:
        {
          let i32 = read_uint4();
          if (i32 > 0x7fffffff) {
            i32 -= 0x100000000;
          }
          stack.push(i32);
        }
        break;
      case BININT1:
        stack.push(bytebuffer[offset++]);
        break;
      case BININT2:
        {
          const v = bytebuffer[offset] + bytebuffer[offset + 1] * 256;
          stack.push(v);
          offset += 2;
        }
        break;
      case EMPTY_DICT:
        stack.push({});
        break;
      case EMPTY_LIST:
        stack.push([]);
        break;
      case FRAME:
        offset += 8;
        break;
      case LONG1:
        {
          const s = bytebuffer[offset++];
          if (s <= 8) {
            for (let i = 0; i < s; i++) {
              scratch_bytes[i] = bytebuffer[offset++];
            }
            const fill = scratch_bytes[s - 1] >= 128 ? 0xff : 0x0;
            for (let i = s; i < 8; i++) {
              scratch_bytes[i] = fill;
            }
            stack.push(Number(big[0]));
          } else { // BigInt
            let scratch_bytes_unbounded = [];
            for (let i = 0; i < s; i++) {
              scratch_bytes_unbounded.push(bytebuffer[offset++]);
            }

            // BigInt can only convert from unsigned hex, thus we need to
            // convert from twos-complement if negative
            const negative = scratch_bytes_unbounded[s - 1] >= 128;
            if (negative) {
              // implements scratch_bytes_unbounded = ~scratch_bytes_unbounded + 1
              // byte-by-byte.
              let carry = 1;
              for (let i = 0; i < s; i++) {
                const twos_complement = (0xff ^ scratch_bytes_unbounded[i]) + carry;
                carry = twos_complement > 0xff ? 1 : 0;
                scratch_bytes_unbounded[i] = 0xff & twos_complement;
              }
            }

            const hex_str = Array.from(scratch_bytes_unbounded.reverse(), byte => {
              return byte.toString(16).padStart(2, '0');
            }).join('');

            const big_int = negative ? -BigInt(`0x${hex_str}`) : BigInt(`0x${hex_str}`);
            stack.push(big_int);
          }
        }
        break;
      case LONG_BINGET:
        {
          const idx = read_uint4();
          stack.push(memo[idx]);
        }
        break;
      case MARK:
        marks.push(stack.length);
        break;
      case MEMOIZE:
        memo[memo_id++] = stack.at(-1);
        break;
      case BINPUT:
        memo[bytebuffer[offset++]] = stack.at(-1);
        break;
      case LONG_BINPUT:
        memo[read_uint4()] = stack.at(-1);
        break;
      case SETITEMS:
        {
          const mark = marks.pop();
          const d = stack[mark - 1];
          setitems(d, mark);
        }
        break;
      case SETITEM: {
        const v = stack.pop();
        const k = stack.pop();
        stack.at(-1)[k] = v;
        break;
      }
      case DICT:
        {
          const mark = marks.pop();
          const d = {};
          setitems(d, mark);
          stack.push(d);
        }
        break;
      case SHORT_BINUNICODE:
        {
          const n = bytebuffer[offset++];
          stack.push(decoder.decode(new Uint8Array(buffer, offset, n)));
          offset += n;
        }
        break;
      case BINUNICODE:
        {
          const n = read_uint4();
          stack.push(decoder.decode(new Uint8Array(buffer, offset, n)));
          offset += n;
        }
        break;
      case STOP:
        return stack.pop();
      case EMPTY_TUPLE:
        stack.push([]);
        break;
      case TUPLE1:
        stack.push([stack.pop()]);
        break;
      case TUPLE2:
        stack.push(stack.splice(-2, Infinity));
        break;
      case TUPLE3:
        stack.push(stack.splice(-3, Infinity));
        break;
      case BINFLOAT:
        for (let i = 7; i >= 0; i--) {
          // stored in big-endian order
          scratch_bytes[i] = bytebuffer[offset++];
        }
        stack.push(float64[0]);
        break;
      default:
        throw new Error(`UNKNOWN OPCODE: ${opcode}`);
    }
  }
}

function decode_base64(input) {
  function decode_char(i, shift) {
    const nChr = input.charCodeAt(i);
    const r =
      nChr > 64 && nChr < 91
        ? nChr - 65
        : nChr > 96 && nChr < 123
        ? nChr - 71
        : nChr > 47 && nChr < 58
        ? nChr + 4
        : nChr === 43
        ? 62
        : nChr === 47
        ? 63
        : 0;
    return r << shift;
  }
  const output = new Uint8Array((input.length / 4) * 3);
  for (let i = 0, j = 0; i < input.length; i += 4, j += 3) {
    const u24 =
      decode_char(i, 18) +
      decode_char(i + 1, 12) +
      decode_char(i + 2, 6) +
      decode_char(i + 3);
    output[j] = u24 >> 16;
    output[j + 1] = (u24 >> 8) & 0xff;
    output[j + 2] = u24 & 0xff;
  }
  return output.buffer;
}

const kinds = {
  'Active Memory Timeline': create_trace_view,
  'Allocator State History': create_segment_view,
  'Active Cached Segment Timeline': (dst, snapshot, device) =>
    create_trace_view(dst, snapshot, device, true),
  'Allocator Settings': create_settings_view,
};

const snapshot_cache = {};
const snapshot_to_loader = {};
const snapshot_to_url = {};
const selection_to_div = {};

const style = `
:root {
  --bg-primary: #0a0e14;
  --bg-secondary: #131922;
  --bg-tertiary: #1a2233;
  --bg-elevated: #1e2738;
  --border-color: #2d3a4f;
  --border-glow: rgba(99, 179, 237, 0.3);
  --text-primary: #e6edf3;
  --text-secondary: #8b949e;
  --text-muted: #6e7681;
  --accent-primary: #63b3ed;
  --accent-secondary: #7c3aed;
  --accent-gradient: linear-gradient(135deg, #63b3ed 0%, #7c3aed 100%);
  --success: #4ade80;
  --warning: #fbbf24;
  --error: #f87171;
  --shadow-sm: 0 2px 8px rgba(0, 0, 0, 0.3);
  --shadow-md: 0 4px 16px rgba(0, 0, 0, 0.4);
  --shadow-lg: 0 8px 32px rgba(0, 0, 0, 0.5);
  --font-sans: 'Outfit', system-ui, sans-serif;
  --font-mono: 'JetBrains Mono', 'Fira Code', monospace;
}

* {
  box-sizing: border-box;
}

html, body {
  height: 100%;
  margin: 0;
  padding: 0;
  overflow: hidden;
  background: var(--bg-primary);
  color: var(--text-primary);
  font-family: var(--font-sans);
}

body {
  display: flex;
  flex-direction: column;
  background: 
    radial-gradient(ellipse 80% 50% at 50% -20%, rgba(99, 179, 237, 0.08), transparent),
    radial-gradient(ellipse 60% 40% at 80% 100%, rgba(124, 58, 237, 0.06), transparent),
    var(--bg-primary);
}

pre {
  margin: 0;
  font-family: var(--font-mono);
  font-size: 13px;
  line-height: 1.6;
  color: var(--text-secondary);
}

/* Header Controls Bar */
.controls-bar {
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 16px 24px;
  background: var(--bg-secondary);
  border-bottom: 1px solid var(--border-color);
  flex-shrink: 0;
  backdrop-filter: blur(10px);
}

.controls-bar::before {
  content: '◇';
  font-size: 20px;
  background: var(--accent-gradient);
  -webkit-background-clip: text;
  -webkit-text-fill-color: transparent;
  background-clip: text;
  margin-right: 8px;
}

.app-title {
  font-size: 18px;
  font-weight: 600;
  letter-spacing: -0.02em;
  background: var(--accent-gradient);
  -webkit-background-clip: text;
  -webkit-text-fill-color: transparent;
  background-clip: text;
  margin-right: 24px;
  white-space: nowrap;
}

.control-group {
  display: flex;
  align-items: center;
  gap: 8px;
}

.control-label {
  font-size: 12px;
  font-weight: 500;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--text-muted);
}

/* Custom Select Styling */
select {
  appearance: none;
  background: var(--bg-tertiary);
  border: 1px solid var(--border-color);
  border-radius: 8px;
  padding: 10px 36px 10px 14px;
  font-family: var(--font-sans);
  font-size: 14px;
  font-weight: 500;
  color: var(--text-primary);
  cursor: pointer;
  transition: all 0.2s ease;
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='%238b949e' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M6 9l6 6 6-6'/%3E%3C/svg%3E");
  background-repeat: no-repeat;
  background-position: right 10px center;
  min-width: 160px;
}

select:hover {
  border-color: var(--accent-primary);
  box-shadow: 0 0 0 3px rgba(99, 179, 237, 0.15);
}

select:focus {
  outline: none;
  border-color: var(--accent-primary);
  box-shadow: 0 0 0 3px rgba(99, 179, 237, 0.25);
}

select option {
  background: var(--bg-secondary);
  color: var(--text-primary);
  padding: 8px;
}

/* File Input Styling */
input[type="file"] {
  display: none;
}

.file-upload-btn {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 10px 18px;
  background: var(--accent-gradient);
  border: none;
  border-radius: 8px;
  font-family: var(--font-sans);
  font-size: 14px;
  font-weight: 600;
  color: white;
  cursor: pointer;
  transition: all 0.2s ease;
  box-shadow: var(--shadow-sm);
}

.file-upload-btn:hover {
  transform: translateY(-1px);
  box-shadow: var(--shadow-md), 0 0 20px rgba(99, 179, 237, 0.3);
}

.file-upload-btn:active {
  transform: translateY(0);
}

.file-upload-btn svg {
  width: 16px;
  height: 16px;
}

/* Divider */
.controls-divider {
  width: 1px;
  height: 32px;
  background: var(--border-color);
  margin: 0 8px;
}

/* Main Content Area */
.main-content {
  flex: 1;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  position: relative;
}

/* Empty State / Drop Zone */
.drop-zone {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 24px;
  padding: 48px;
  margin: 24px;
  border: 2px dashed var(--border-color);
  border-radius: 16px;
  background: var(--bg-secondary);
  transition: all 0.3s ease;
}

.drop-zone:hover,
.drop-zone.drag-over {
  border-color: var(--accent-primary);
  background: rgba(99, 179, 237, 0.05);
}

.drop-zone-icon {
  width: 64px;
  height: 64px;
  color: var(--text-muted);
  opacity: 0.6;
}

.drop-zone-text {
  font-size: 18px;
  font-weight: 500;
  color: var(--text-secondary);
  text-align: center;
}

.drop-zone-subtext {
  font-size: 14px;
  color: var(--text-muted);
}

/* Grid Layout for Views */
.view-container {
  flex: 1;
  display: grid;
  grid-template-columns: 1fr 2fr;
  grid-template-rows: 2fr 1fr;
  gap: 16px;
  padding: 16px 24px 24px;
  height: calc(100% - 70px);
  overflow: hidden;
}

.view-container > div {
  background: var(--bg-secondary);
  border: 1px solid var(--border-color);
  border-radius: 12px;
  overflow: hidden;
}

/* Event List Panel */
.event-list-panel {
  grid-column: 1;
  grid-row: 1;
  display: flex;
  flex-direction: column;
}

.panel-header {
  padding: 12px 16px;
  background: var(--bg-tertiary);
  border-bottom: 1px solid var(--border-color);
  font-size: 13px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--text-secondary);
}

.event-list {
  flex: 1;
  overflow: auto;
  padding: 8px;
}

.event-list pre {
  padding: 10px 14px;
  margin: 4px 0;
  border-radius: 8px;
  cursor: pointer;
  transition: all 0.15s ease;
  border: 1px solid transparent;
  font-size: 12px;
}

.event-list pre:hover {
  background: var(--bg-tertiary);
  border-color: var(--border-color);
}

.event-list pre.selected {
  background: rgba(99, 179, 237, 0.15);
  border-color: var(--accent-primary);
  color: var(--text-primary);
}

/* Memory View Panel */
.memory-view-panel {
  grid-column: 2;
  grid-row: 1;
  padding: 16px;
  background: var(--bg-secondary);
}

.memory-view-panel svg {
  width: 100%;
  height: 100%;
}

/* Stack Info Panel */
.stack-info-panel {
  grid-column: 1 / 3;
  grid-row: 2;
  padding: 16px;
  overflow: auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.stack-legend {
  display: flex;
  gap: 16px;
  font-size: 11px;
  padding: 8px 12px;
  background: var(--bg-tertiary);
  border-radius: 6px;
  flex-shrink: 0;
}

.stack-legend-item {
  display: flex;
  align-items: center;
  gap: 6px;
}

.stack-legend-dot {
  width: 10px;
  height: 10px;
  border-radius: 2px;
}

.stack-info-panel pre {
  padding: 16px;
  background: var(--bg-primary);
  border-radius: 8px;
  border: 1px solid var(--border-color);
  flex: 1;
  overflow: auto;
  margin: 0;
}

/* SVG Styling */
svg rect[fill="white"] {
  fill: var(--bg-tertiary) !important;
}

svg text {
  fill: var(--text-secondary);
  font-family: var(--font-mono);
}

svg .tick line {
  stroke: var(--border-color);
}

svg .tick text {
  fill: var(--text-muted);
  font-size: 11px;
}

svg .domain {
  stroke: var(--border-color);
}

/* Trace View Specific */
.trace-view-container {
  display: grid;
  grid-template-columns: 1fr;
  grid-template-rows: 10fr 1fr 8fr;
  height: 100%;
  gap: 16px;
  padding: 16px 24px 24px;
}

.trace-view-container > svg {
  background: var(--bg-secondary);
  border: 1px solid var(--border-color);
  border-radius: 12px;
}

.trace-view-container > div {
  background: var(--bg-secondary);
  border: 1px solid var(--border-color);
  border-radius: 12px;
  padding: 16px;
  overflow: auto;
}

/* Detail Slider */
input[type="range"] {
  appearance: none;
  width: 200px;
  height: 6px;
  background: var(--bg-tertiary);
  border-radius: 3px;
  cursor: pointer;
}

input[type="range"]::-webkit-slider-thumb {
  appearance: none;
  width: 18px;
  height: 18px;
  background: var(--accent-gradient);
  border-radius: 50%;
  cursor: pointer;
  box-shadow: var(--shadow-sm);
  transition: transform 0.15s ease;
}

input[type="range"]::-webkit-slider-thumb:hover {
  transform: scale(1.15);
}

input[type="range"]::-moz-range-thumb {
  width: 18px;
  height: 18px;
  background: var(--accent-primary);
  border-radius: 50%;
  cursor: pointer;
  border: none;
}

label {
  font-size: 13px;
  color: var(--text-secondary);
  margin-left: 12px;
}

/* Scrollbar Styling */
::-webkit-scrollbar {
  width: 10px;
  height: 10px;
}

::-webkit-scrollbar-track {
  background: var(--bg-primary);
  border-radius: 5px;
}

::-webkit-scrollbar-thumb {
  background: var(--bg-tertiary);
  border-radius: 5px;
  border: 2px solid var(--bg-primary);
}

::-webkit-scrollbar-thumb:hover {
  background: var(--border-color);
}

/* Animations */
@keyframes fadeIn {
  from { opacity: 0; transform: translateY(8px); }
  to { opacity: 1; transform: translateY(0); }
}

@keyframes pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.6; }
}

.fade-in {
  animation: fadeIn 0.3s ease forwards;
}

/* Polygon/Block hover states in SVG */
polygon {
  transition: opacity 0.15s ease;
  cursor: pointer;
}

polygon:hover {
  opacity: 0.85;
}

/* Grid lines styling */
.tick line {
  stroke: rgba(45, 58, 79, 0.5);
  stroke-dasharray: 2, 4;
}

/* Axis path */
.domain {
  stroke: #2d3a4f;
}

/* Brush selection styling */
.selection {
  fill: rgba(99, 179, 237, 0.3);
  stroke: #63b3ed;
  stroke-width: 1;
}

.handle {
  fill: #63b3ed;
}


/* Tooltip-like appearance for selected items */
rect[stroke="#fbbf24"], polygon[stroke="#fbbf24"] {
  filter: drop-shadow(0 0 4px rgba(251, 191, 36, 0.4));
}
`;

const head = d3.select('head');
head.append('style').text(style);
const body = d3.select('body');

// Create controls bar
const controlsBar = body.append('div').attr('class', 'controls-bar');
controlsBar.append('span').attr('class', 'app-title').text('Memory Visualizer');

// Snapshot selector
const snapshotGroup = controlsBar.append('div').attr('class', 'control-group');
snapshotGroup.append('span').attr('class', 'control-label').text('Snapshot');
const snapshot_select = snapshotGroup.append('select');

// View selector
const viewGroup = controlsBar.append('div').attr('class', 'control-group');
viewGroup.append('span').attr('class', 'control-label').text('View');
const view = viewGroup.append('select');
for (const x in kinds) {
  view.append('option').text(x);
}

// GPU selector
const gpuGroup = controlsBar.append('div').attr('class', 'control-group');
gpuGroup.append('span').attr('class', 'control-label').text('Device');
const gpu = gpuGroup.append('select');

// Divider
controlsBar.append('div').attr('class', 'controls-divider');

// Main content container
const mainContent = body.append('div').attr('class', 'main-content');

function unpickle_and_annotate(data) {
  data = unpickle(data);
  console.log(data);
  annotate_snapshot(data);
  return data;
}

function snapshot_change(f) {
  const view_value = view.node().value;
  let no_starting_gpu = gpu.node().value == '';
  let device = Number(gpu.node().value);
  const snapshot = snapshot_cache[f];
  gpu.selectAll('option').remove();
  const has_segments = {};
  for (const s of snapshot.segments) {
    has_segments[s.device] = true;
  }
  let device_valid = false;
  let maxTraceLength = -1;
  let defaultDevice = null;
  for (const [i, trace] of snapshot.device_traces.entries()) {
    if (trace.length > 0 || i in has_segments) {
      gpu.append('option').text(i);
      if (trace.length > maxTraceLength) {
        maxTraceLength = trace.length;
        defaultDevice = i;
      }
      if (i === device) {
        device_valid = true;
        gpu.node().selectedIndex = gpu.node().children.length - 1;
      }
    }
  }
  if (!device_valid) {
    device = Number(gpu.node().value);
  }

  if (no_starting_gpu) {
    device = defaultDevice;
    gpu.node().value = device;
  }

  const key = [f, view_value, device];
  if (!(key in selection_to_div)) {
    selection_to_div[key] = mainContent.append('div').attr('class', 'fade-in');
    kinds[view_value](selection_to_div[key], snapshot, device);
  }
  const selected_div = selection_to_div[key];

  selected_div.attr('style', 'display: flex; flex-direction: column; flex: 1; overflow: hidden;');
}

function selected_change() {
  for (const d of Object.values(selection_to_div)) {
    d.attr('style', 'display: none; height: 100%');
  }
  const f = snapshot_select.node().value;
  if (f === '') {
    return;
  }
  if (!(f in snapshot_cache)) {
    snapshot_to_loader[f](f);
  } else {
    snapshot_change(f);
  }
}

snapshot_select.on('change', selected_change);
view.on('change', selected_change);
gpu.on('change', selected_change);

// File upload button in controls bar
const fileUploadLabel = controlsBar.append('label')
  .attr('class', 'file-upload-btn');
fileUploadLabel.html(`
  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
    <polyline points="17 8 12 3 7 8"/>
    <line x1="12" y1="3" x2="12" y2="15"/>
  </svg>
  Upload Snapshot
`);

const fileInput = fileUploadLabel.append('input')
  .attr('type', 'file')
  .attr('multiple', true)
  .on('change', function () {
    Array.from(this.files).forEach(file => {
      add_snapshot(file.name, unique_name => {
        const reader = new FileReader();
        reader.onload = e =>
          finished_loading(unique_name, e.target.result);
        reader.readAsArrayBuffer(file);
      });
    });
    this.value = null;
    snapshot_select.node().selectedIndex =
      snapshot_select.node().options.length - 1;
    selected_change();
  });

// Drag and drop handling
mainContent.on('dragover', (event) => {
  event.preventDefault();
  mainContent.select('.drop-zone').classed('drag-over', true);
});

mainContent.on('dragleave', (event) => {
  mainContent.select('.drop-zone').classed('drag-over', false);
});

mainContent.on('drop', (event) => {
  event.preventDefault();
  mainContent.select('.drop-zone').classed('drag-over', false);
  console.log(event.dataTransfer.files);
  Array.from(event.dataTransfer.files).forEach(file => {
    add_snapshot(file.name, unique_name => {
      const reader = new FileReader();
      reader.onload = e => {
        finished_loading(unique_name, e.target.result);
      };
      reader.readAsArrayBuffer(file);
    });
  });
  snapshot_select.node().selectedIndex =
    snapshot_select.node().options.length - 1;
  selected_change();
});

// Create drop zone / empty state
const dropZone = mainContent.append('div').attr('class', 'drop-zone');
dropZone.html(`
  <svg class="drop-zone-icon" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
    <path d="M13 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/>
    <polyline points="13 2 13 9 20 9"/>
    <line x1="12" y1="18" x2="12" y2="12"/>
    <line x1="9" y1="15" x2="12" y2="12"/>
    <line x1="15" y1="15" x2="12" y2="12"/>
  </svg>
  <div class="drop-zone-text">Drag and drop snapshot files here</div>
  <div class="drop-zone-subtext">or use the Upload Snapshot button above</div>
  <div class="drop-zone-subtext" style="margin-top: 8px; opacity: 0.6;">Your data stays local — nothing is uploaded to any server</div>
`);

selection_to_div[''] = dropZone;

let next_unique_n = 1;
function add_snapshot(name, loader) {
  if (name in snapshot_to_loader) {
    name = `${name} (${next_unique_n++})`;
  }
  snapshot_select.append('option').text(name);
  snapshot_to_loader[name] = loader;
}

function finished_loading(name, data) {
  snapshot_cache[name] = unpickle_and_annotate(data);
  snapshot_change(name);
}

export function add_remote_files(files) {
  files.forEach(f =>
    add_snapshot(f.name, unique_name => {
      console.log('fetching', f.url);
      fetch(f.url)
        .then(x => x.arrayBuffer())
        .then(data => finished_loading(unique_name, data));
    }),
  );
  if (files.length > 0) {
    selected_change();
  }
}

export function add_local_files(files, view_value) {
  view.node().value = view_value;
  files.forEach(f =>
    add_snapshot(f.name, unique_name => {
      finished_loading(unique_name, decode_base64(f.base64));
    }),
  );
  if (files.length > 0) {
    selected_change();
  }
}