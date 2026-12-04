import {
  type CSSProperties,
  Children,
  type ComponentProps,
  type ReactElement,
  type ReactNode,
  forwardRef,
  isValidElement,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { flushSync } from 'react-dom'
import { twMerge } from 'tailwind-merge'

/* ── Types ──────────────────────────────────────────────────────── */

/** Imperative handle exposed by VirtualTable via ref. */
export interface VirtualTableHandle {
  /** Current scroll position in pixels. */
  readonly scrollTop: number
  /** Scroll to an absolute pixel offset. */
  scrollTo: (px: number) => void
  /** Adjust the scroll position by the given number of pixels. */
  scrollBy: (px: number) => void
}

export interface VirtualTableProps<
  TExtras extends Record<string, unknown> = {},
> {
  /** Total number of rows in the dataset */
  totalCount: number
  /** Fixed height of each row in pixels */
  rowHeight: number
  /** Gap between rows in pixels (default: 0) */
  rowGap?: number
  /** Number of extra rows rendered above/below viewport (default: 5) */
  overscan?: number
  /**
   * Whether the imperative `scrollBy` handle adjusts scroll position.
   * Set to `false` to disable automatic scroll correction from the cache.
   * Default: `true`.
   */
  adjustScrollPosition?: boolean

  /**
   * Stable key for the row at an index, undefined if it has none yet.
   * `useTableCache` returns one that yields the item's ID, so spreading the
   * cache wires it up. With it a row keeps its DOM node and local state when
   * rows are inserted or removed above it; without it rows are keyed by index.
   */
  getRowKey?: (index: number) => string | number | undefined

  /** Called when the visible row range changes (for triggering page fetches) */
  onRangeChange?: (range: { start: number; end: number }) => void
  /** Called on every scroll event with the current scroll position and total scrollable height */
  onScroll?: (scrollTop: number, scrollHeight: number) => void
  /**
   * Additional className for the outer container.
   * Can be a string or a callback that receives the parsed column definitions.
   */
  className?:
    | string
    | ((columns: ReadonlyArray<VirtualTableColumnDef<TExtras>>) => string)
  /** Accessible label for the table */
  'aria-label'?: string
  /**
   * Additional inline styles for the outer container.
   * Can be a CSSProperties object or a callback that receives the parsed column definitions.
   */
  style?:
    | CSSProperties
    | ((
        columns: ReadonlyArray<VirtualTableColumnDef<TExtras>>,
      ) => CSSProperties)
  children: ReactNode
}

export interface VirtualTableHeaderProps {
  className?: string
  children: ReactNode
}

export interface VirtualTableColumnProps {
  /** Column width. Number for pixels, string for CSS grid values (e.g. '1fr'). Defaults to '1fr'. */
  width?: number | string
  /** Optional className for the header cell */
  className?: string
  /** Whether this column can be resized by dragging. Default: false */
  resizable?: boolean
  /** Minimum width in pixels during resize. Default: 50 */
  minWidth?: number
  /** Maximum width in pixels during resize */
  maxWidth?: number

  /** Called when a resize drag starts */
  onResizeStart?: () => void
  /** Called when a resize drag ends with the final pixel width, original width, and equivalent fr value */
  onResizeEnd?: (width: number, startWidth: number, frValue: number) => void
  children?: ReactNode
}

export interface VirtualTableBodyProps {
  children: (index: number) => ReactNode | null
}

export interface VirtualTableRowProps extends ComponentProps<'div'> {}

export interface VirtualTableSkeletonRowProps extends ComponentProps<'div'> {}

export interface VirtualTableCellProps extends ComponentProps<'div'> {
  /** Show cell content only on row hover */
  showOnHover?: boolean
  /** Number of columns this cell spans */
  colSpan?: number
}

export interface VirtualTableEmptyProps {
  className?: string
  children: ReactNode
}

export interface VirtualTableFooterProps {
  className?: string
  children: (range: { start: number; end: number }) => ReactNode
}

/* ── Column definition (public) ─────────────────────────────────── */

/** Parsed column definition exposed to className/style callbacks. */
export type VirtualTableColumnDef<
  TExtras extends Record<string, unknown> = {},
> = {
  width?: number | string
  header?: ReactNode
  className?: string
  resizable?: boolean
  minWidth?: number
  maxWidth?: number
  onResizeStart?: () => void
  onResizeEnd?: (width: number, startWidth: number, frValue: number) => void
} & TExtras

/* ── Internal types ─────────────────────────────────────────────── */

interface Slots {
  header: { className?: string; columns: VirtualTableColumnDef[] } | null
  body: VirtualTableBodyProps | null
  skeletonRow: VirtualTableSkeletonRowProps | null
  empty: VirtualTableEmptyProps | null
  footer: VirtualTableFooterProps | null
}

/* ── Slot system ───────────────────────────────────────────────── */

/** Make keys present in D optional in P, leaving everything else unchanged. */
type PropsWithDefaults<P, D extends Partial<P>> = Omit<P, keyof D> &
  Partial<Pick<P, Extract<keyof D, keyof P>>>

export interface SlotComponent<P, D extends Partial<P> = Partial<P>> {
  (props: PropsWithDefaults<P, D>): ReactNode
  slot: string
  slotDefaults: D
}

function asSlot<P, D extends Partial<P> = Partial<P>>(
  slot: string,
  defaults?: D,
): SlotComponent<P, D> {
  const Component = (() => null) as unknown as SlotComponent<P, D>
  Component.slot = slot
  Component.slotDefaults = (defaults ?? {}) as D
  return Component
}

export function createTableHeader<
  D extends Partial<VirtualTableHeaderProps> = {},
>(defaults?: D): SlotComponent<VirtualTableHeaderProps, D> {
  return asSlot('header', defaults)
}

export function createTableColumn<
  TExtras extends Record<string, unknown> = {},
  D extends Partial<VirtualTableColumnProps & TExtras> = {},
>(defaults?: D): SlotComponent<VirtualTableColumnProps & TExtras, D> {
  return asSlot('column', defaults)
}

export function createTableBody<D extends Partial<VirtualTableBodyProps> = {}>(
  defaults?: D,
): SlotComponent<VirtualTableBodyProps, D> {
  return asSlot('body', defaults)
}

export function createTableSkeletonRow<
  D extends Partial<VirtualTableSkeletonRowProps> = {},
>(defaults?: D): SlotComponent<VirtualTableSkeletonRowProps, D> {
  return asSlot('skeletonRow', defaults)
}

export function createTableEmpty<
  D extends Partial<VirtualTableEmptyProps> = {},
>(defaults?: D): SlotComponent<VirtualTableEmptyProps, D> {
  return asSlot('empty', defaults)
}

export function createTableFooter<
  D extends Partial<VirtualTableFooterProps> = {},
>(defaults?: D): SlotComponent<VirtualTableFooterProps, D> {
  return asSlot('footer', defaults)
}

export function createTableRow<D extends Partial<VirtualTableRowProps> = {}>(
  defaults?: D,
): SlotComponent<VirtualTableRowProps, D> {
  return asSlot('row', defaults)
}

/* ── Constants ──────────────────────────────────────────────────── */

/**
 * Tallest the scrollable body is made. Browsers stop laying out beyond a
 * height of their own (about 17.9 million pixels in Firefox, 33.5 million in
 * Chrome and Safari); rows past it could never be scrolled to. A taller
 * dataset is squeezed into this height instead — see `virtualScroll`.
 */
const MAX_BODY_HEIGHT = 15_000_000

const GRID_VAR = '--vtable-grid-cols'
const GRID_VAR_REF = `var(${GRID_VAR})`

/* ── Helpers ────────────────────────────────────────────────────── */

function buildGridTemplate(columns: VirtualTableColumnDef[]): string {
  return columns
    .map((col) => {
      if (typeof col.width === 'number') {
        return `${col.width}px`
      }
      const min = col.minWidth ? `${col.minWidth}px` : '0'
      if (typeof col.width === 'string') {
        return `minmax(${min}, ${col.width})`
      }
      return `minmax(${min}, 1fr)`
    })
    .join(' ')
}

/**
 * Map the scroll position of a body squeezed into `MAX_BODY_HEIGHT` onto the
 * full height of the dataset: the scrollbar's travel covers every row, so one
 * pixel scrolled moves the rows by `ratio` pixels. With nothing cut off the
 * ratio is 1 and both positions are the same.
 *
 * `scrollMax` is how far the element can scroll, `cutOff` the height the body
 * is short of the dataset's.
 */
function virtualScroll(scrollTop: number, scrollMax: number, cutOff: number) {
  if (cutOff <= 0 || scrollMax <= 0) {
    return { top: scrollTop, ratio: 1 }
  }
  const ratio = (scrollMax + cutOff) / scrollMax
  return { top: scrollTop * ratio, ratio }
}

/* ── Slot Components (render nothing — used as config markers) ── */

const VirtualTableHeader = asSlot<VirtualTableHeaderProps>('header')
const VirtualTableColumn = asSlot<VirtualTableColumnProps>('column')
const VirtualTableBody = asSlot<VirtualTableBodyProps>('body')
const VirtualTableRow = asSlot<VirtualTableRowProps>('row')
const VirtualTableSkeletonRow =
  asSlot<VirtualTableSkeletonRowProps>('skeletonRow')
const VirtualTableEmpty = asSlot<VirtualTableEmptyProps>('empty')
const VirtualTableFooter = asSlot<VirtualTableFooterProps>('footer')

function slotIs(child: React.ReactElement, slot: string): boolean {
  return (child.type as any)?.slot === slot
}

function extractSlots(children: ReactNode): Slots {
  let header: Slots['header'] = null
  let body: Slots['body'] = null
  let skeletonRow: Slots['skeletonRow'] = null
  let empty: Slots['empty'] = null
  let footer: Slots['footer'] = null

  Children.forEach(children, (child) => {
    if (!isValidElement(child)) {
      return
    }

    if (slotIs(child, 'header')) {
      const defaults = (child.type as any).slotDefaults ?? {}
      const props = child.props as VirtualTableHeaderProps
      const columns: VirtualTableColumnDef[] = []
      Children.forEach(props.children, (col) => {
        if (isValidElement(col) && slotIs(col, 'column')) {
          const d = (col.type as any).slotDefaults ?? {}
          const {
            width,
            children: colChildren,
            className: colClassName,
            resizable,
            minWidth,
            maxWidth,
            onResizeStart,
            onResizeEnd,
            ...pExtras
          } = col.props as VirtualTableColumnProps & Record<string, unknown>
          const {
            width: dw,
            className: dc,
            resizable: dr,
            minWidth: dmin,
            maxWidth: dmax,
            onResizeStart: drs,
            onResizeEnd: dre,
            ...dExtras
          } = d
          columns.push({
            ...dExtras,
            ...pExtras,
            width: width ?? dw,
            header: colChildren,
            className: twMerge(dc as string, colClassName),
            resizable: resizable ?? dr,
            minWidth: minWidth ?? dmin,
            maxWidth: maxWidth ?? dmax,
            onResizeStart: onResizeStart ?? drs,
            onResizeEnd: onResizeEnd ?? dre,
          })
        }
      })
      header = {
        className: twMerge(defaults.className as string, props.className),
        columns,
      }
    } else if (slotIs(child, 'body')) {
      body = child.props as VirtualTableBodyProps
    } else if (slotIs(child, 'skeletonRow')) {
      const defaults = (child.type as any).slotDefaults ?? {}
      const props = child.props as VirtualTableSkeletonRowProps
      skeletonRow = {
        ...defaults,
        ...props,
        className: twMerge(defaults.className as string, props.className),
      }
    } else if (slotIs(child, 'empty')) {
      const defaults = (child.type as any).slotDefaults ?? {}
      const props = child.props as VirtualTableEmptyProps
      empty = {
        ...defaults,
        ...props,
        className: twMerge(defaults.className as string, props.className),
      }
    } else if (slotIs(child, 'footer')) {
      const defaults = (child.type as any).slotDefaults ?? {}
      const props = child.props as VirtualTableFooterProps
      footer = {
        ...defaults,
        ...props,
        className: twMerge(defaults.className as string, props.className),
      }
    }
  })

  return { header, body, skeletonRow, empty, footer }
}

/* ── Resize Handle ─────────────────────────────────────────────── */

interface ResizeHandleProps {
  onMouseDown: (e: React.MouseEvent) => void
}

function ResizeHandle({ onMouseDown }: ResizeHandleProps) {
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      className="resizer absolute right-0 top-0 z-10 h-full w-1.5 cursor-col-resize"
      onMouseDown={onMouseDown}
    />
  )
}

/* ── Cell ───────────────────────────────────────────────────────── */

function VirtualTableCell({
  className,
  style,
  showOnHover,
  colSpan,
  ...rest
}: VirtualTableCellProps) {
  return (
    <div
      role="cell"
      className={twMerge(
        'overflow-hidden text-ellipsis whitespace-nowrap',
        showOnHover &&
          'not-group-hover/row:*:delay-200 *:opacity-10 *:transition-opacity *:duration-300 *:ease-in-out group-hover/row:*:opacity-100',
        className,
      )}
      style={colSpan ? { gridColumn: `span ${colSpan}`, ...style } : style}
      {...rest}
    />
  )
}

/* ── Data Row ──────────────────────────────────────────────────── */

interface DataRowProps {
  index: number
  /** Distance from the top of the body in pixels */
  top: number
  rowHeight: number
  rowProps: ComponentProps<'div'>
  children: ReactNode
}

function DataRow({ index, top, rowHeight, rowProps, children }: DataRowProps) {
  const { className, style, ...restProps } = rowProps
  return (
    <div
      className="absolute w-full will-change-transform contain-[layout_style_paint]"
      style={{
        height: rowHeight,
        transform: `translateY(${top}px)`,
      }}
    >
      <div
        role="row"
        aria-rowindex={index + 1}
        className={twMerge('group/row h-full grid items-center', className)}
        style={{
          gridTemplateColumns: GRID_VAR_REF,
          ...style,
        }}
        {...restProps}
      >
        {children}
      </div>
    </div>
  )
}

/* ── Row slot ──────────────────────────────────────────────────── */

interface RowSlotProps {
  index: number
  top: number
  rowHeight: number
  renderRow: (index: number) => ReactNode | null
  skeletonRow: Slots['skeletonRow']
  /**
   * The props object VirtualTable was rendered with. React hands a component
   * the same object again when it re-renders for its own state — which is what
   * a scroll is — and a new one whenever its parent rendered. So while this is
   * unchanged, nobody has offered new content for the row.
   */
  tableProps: object
}

/**
 * One visible row: asks the body's render function for its content and falls
 * back to the skeleton row. Memoized, so a scroll renders only the rows that
 * come into view, not the ones that merely stay.
 */
const RowSlot = memo(
  function RowSlot({
    index,
    top,
    rowHeight,
    renderRow,
    skeletonRow,
  }: RowSlotProps) {
    const content = renderRow(index)
    if (content === null) {
      if (!skeletonRow) {
        return null
      }
      const { children: skeletonContent, ...skeletonProps } = skeletonRow
      return (
        <DataRow
          index={index}
          top={top}
          rowHeight={rowHeight}
          rowProps={skeletonProps}
        >
          {skeletonContent}
        </DataRow>
      )
    }

    const rowElement = content as ReactElement
    const rowDefaults = (rowElement.type as any)?.slotDefaults ?? {}
    const rawProps = rowElement.props as VirtualTableRowProps
    const { children: cellContent, ...userRowProps } = rawProps
    const rowProps = {
      ...rowDefaults,
      ...userRowProps,
      className: twMerge(
        rowDefaults.className as string,
        userRowProps.className,
      ),
    }

    return (
      <DataRow
        index={index}
        top={top}
        rowHeight={rowHeight}
        rowProps={rowProps}
      >
        {cellContent}
      </DataRow>
    )
  },
  (previous, next) =>
    previous.index === next.index &&
    previous.top === next.top &&
    previous.rowHeight === next.rowHeight &&
    previous.tableProps === next.tableProps,
)

/* ── Skeleton → SVG background snapshot ────────────────────────── */

/**
 * CSS properties inlined into the SVG snapshot.  Kept minimal to
 * produce a small data-URL while still capturing all visual detail.
 */
const SNAPSHOT_CSS_PROPS: string[] = [
  // Box model & layout
  'display',
  'position',
  'top',
  'right',
  'bottom',
  'left',
  'width',
  'height',
  'min-width',
  'max-width',
  'min-height',
  'max-height',
  'margin',
  'padding',
  'box-sizing',
  // Grid
  'grid-template-columns',
  'grid-column',
  'align-items',
  'gap',
  // Visual
  'background',
  'background-color',
  'border',
  'border-radius',
  'opacity',
  'overflow',
  'z-index',
  // Text (in case skeleton cells contain text placeholders)
  'color',
  'font-size',
  'font-family',
  'font-weight',
  'line-height',
]

/**
 * Materialise a `::before` or `::after` pseudo-element as a real
 * `<div>` and insert it into `target`.  This is necessary because
 * `cloneNode` does not capture pseudo-elements.
 */
function materializePseudo(
  source: Element,
  target: HTMLElement,
  pseudo: '::before' | '::after',
): void {
  const ps = getComputedStyle(source, pseudo)
  const content = ps.getPropertyValue('content')
  // Skip if the pseudo doesn't exist
  if (content === 'none' || content === 'normal') {
    return
  }

  // Skip if it has no visible paint (transparent bg + no border)
  const bg = ps.getPropertyValue('background-color')
  const border = ps.getPropertyValue('border')
  const isTransparent = !bg || bg === 'rgba(0, 0, 0, 0)' || bg === 'transparent'
  const noBorder = !border || border.startsWith('0px')
  if (isTransparent && noBorder) {
    return
  }

  const el = document.createElement('div')
  el.dataset.pseudo = pseudo // tag so child-filter can skip it
  for (const prop of SNAPSHOT_CSS_PROPS) {
    const v = ps.getPropertyValue(prop)
    if (v) {
      el.style.setProperty(prop, v)
    }
  }
  if (pseudo === '::before') {
    target.insertBefore(el, target.firstChild)
  } else {
    target.appendChild(el)
  }
}

/** Recursively inline computed styles from `source` onto `target`. */
function inlineComputedStyles(source: Element, target: Element): void {
  if (!(source instanceof HTMLElement) || !(target instanceof HTMLElement)) {
    return
  }

  const computed = getComputedStyle(source)
  target.removeAttribute('class') // classes won't resolve inside SVG
  target.removeAttribute('style')
  for (const prop of SNAPSHOT_CSS_PROPS) {
    const v = computed.getPropertyValue(prop)
    if (v) {
      target.style.setProperty(prop, v)
    }
  }

  // Pseudo-elements can't be cloned — materialise them as real nodes
  materializePseudo(source, target, '::before')
  materializePseudo(source, target, '::after')

  // Recurse into original children (skip any pseudo nodes we just added)
  const srcChildren = source.children
  const tgtChildren = Array.from(target.children).filter(
    (c) => !(c as HTMLElement).dataset?.pseudo,
  )
  for (let i = 0; i < srcChildren.length && i < tgtChildren.length; i++) {
    inlineComputedStyles(srcChildren[i]!, tgtChildren[i]!)
  }
}

/**
 * Capture an element as an SVG data-URL that can be used as a CSS
 * `background-image`.  External styles are inlined and pseudo-elements
 * are materialised so the snapshot is self-contained.
 */
function domToSvgDataUrl(
  source: Element,
  width: number,
  height: number,
): string {
  const clone = source.cloneNode(true) as HTMLElement
  inlineComputedStyles(source, clone)
  clone.setAttribute('xmlns', 'http://www.w3.org/1999/xhtml')

  const html = new XMLSerializer().serializeToString(clone)
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">` +
    `<foreignObject width="100%" height="100%">${html}</foreignObject>` +
    '</svg>'

  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
}

/* ── VirtualTable ──────────────────────────────────────────────── */

function VirtualTableInner<TExtras extends Record<string, unknown> = {}>(
  props: VirtualTableProps<TExtras>,
  ref: React.ForwardedRef<VirtualTableHandle>,
) {
  const {
    totalCount,
    rowHeight,
    rowGap = 0,
    overscan = 5,
    adjustScrollPosition = true,
    getRowKey,

    onRangeChange,
    onScroll: onScrollProp,
    className,
    style: styleProp,
    'aria-label': ariaLabel,
    children,
  } = props
  const scrollRef = useRef<HTMLDivElement>(null)
  const rowgroupRef = useRef<HTMLDivElement>(null)
  const skeletonCaptureRef = useRef<HTMLDivElement>(null)

  // During a column-resize drag the grid template is manipulated via
  // direct DOM access (setProperty) for 60 fps updates.  If React
  // re-renders while the drag is in progress (e.g. from a subscription
  // or scroll event), the inline `style` prop would overwrite the
  // dragged value with the stale React-side template, causing jank.
  // This ref preserves the current drag template so React always
  // writes back the correct value.
  const resizeOverrideRef = useRef<string | null>(null)

  // Track the prop in a ref so the imperative handle (stable identity)
  // always reads the current value without being recreated.
  const adjustRef = useRef(adjustScrollPosition)
  adjustRef.current = adjustScrollPosition

  // ── Body height ──────────────────────────────────────────────
  // What the dataset needs, and what the body is given: beyond
  // MAX_BODY_HEIGHT the rest is reached by scaling the scroll position.
  const totalHeight =
    totalCount > 0 ? totalCount * (rowHeight + rowGap) - rowGap : 0
  const bodyHeight = Math.min(totalHeight, MAX_BODY_HEIGHT)
  const cutOffRef = useRef(0)
  cutOffRef.current = totalHeight - bodyHeight

  /** Scroll position in the dataset's own pixels, and its scale. */
  const readScroll = useCallback(() => {
    const el = scrollRef.current
    if (!el) {
      return { top: 0, ratio: 1, shift: 0 }
    }
    const { top, ratio } = virtualScroll(
      el.scrollTop,
      el.scrollHeight - el.clientHeight,
      cutOffRef.current,
    )
    return { top, ratio, shift: el.scrollTop - top }
  }, [])

  // ── Imperative handle ────────────────────────────────────────
  // Positions are in the dataset's pixels (row index × row stride), whatever
  // the body's real height.
  useImperativeHandle(
    ref,
    () => ({
      get scrollTop() {
        return readScroll().top
      },
      scrollTo: (px: number) => {
        scrollRef.current?.scrollTo({ top: px / readScroll().ratio })
      },
      scrollBy: (px: number) => {
        if (adjustRef.current && scrollRef.current) {
          scrollRef.current.scrollTop += px / readScroll().ratio
        }
      },
    }),
    [readScroll],
  )
  const [visibleRange, setVisibleRange] = useState({ start: 0, end: 0 })
  const prevRangeRef = useRef({ start: 0, end: 0 })
  // How far the rows are moved against their place in the dataset so that
  // they show up at the scaled scroll position. 0 unless the body is capped.
  const [scrollShift, setScrollShift] = useState(0)
  const scrollShiftRef = useRef(0)

  const { header, body, skeletonRow, empty, footer } = extractSlots(children)
  const columns = header?.columns ?? []
  const gridTemplate = buildGridTemplate(columns)
  const renderRow = body?.children ?? (() => null)

  // Resolve callback-form className / style
  const typedColumns = columns as unknown as ReadonlyArray<
    VirtualTableColumnDef<TExtras>
  >
  const resolvedClassName =
    typeof className === 'function' ? className(typedColumns) : className
  const resolvedStyle =
    typeof styleProp === 'function' ? styleProp(typedColumns) : styleProp

  // ── Range computation (pure, no state updates) ─────────────────
  const computeRange = useCallback(() => {
    const el = scrollRef.current
    if (!el || totalCount === 0) {
      return null
    }

    const scrollTop = readScroll().top
    const viewportHeight = el.clientHeight

    const stride = rowHeight + rowGap
    const rawStart = Math.floor(scrollTop / stride)
    const rawEnd = Math.ceil((scrollTop + viewportHeight) / stride)

    const start = Math.max(0, rawStart - overscan)
    const end = Math.min(totalCount, rawEnd + overscan)

    const prev = prevRangeRef.current
    if (prev.start !== start || prev.end !== end) {
      prevRangeRef.current = { start, end }
      return { start, end }
    }
    return null
  }, [totalCount, rowHeight, rowGap, overscan, readScroll])

  /** The shift for the current scroll position, if it is a different one. */
  const computeShift = useCallback(() => {
    const { shift } = readScroll()
    if (shift === scrollShiftRef.current) {
      return null
    }
    scrollShiftRef.current = shift
    return shift
  }, [readScroll])

  // ── Scroll handler (synchronous for flicker-free scrolling) ────
  const handleScroll = useCallback(() => {
    const el = scrollRef.current
    if (el) {
      onScrollProp?.(readScroll().top, el.scrollHeight + cutOffRef.current)
    }
    const range = computeRange()
    const shift = computeShift()
    if (range || shift !== null) {
      flushSync(() => {
        if (range) {
          setVisibleRange(range)
        }
        if (shift !== null) {
          setScrollShift(shift)
        }
      })
    }
  }, [computeRange, computeShift, onScrollProp, readScroll])

  // ── Skeleton background snapshot ───────────────────────────────
  const hasSkeletonSlot = !!skeletonRow
  useLayoutEffect(() => {
    const rowgroup = rowgroupRef.current
    const capture = skeletonCaptureRef.current
    if (!rowgroup || !capture || !hasSkeletonSlot) {
      return
    }

    const applyBackground = () => {
      const source = capture.firstElementChild
      if (!source) {
        return
      }
      const width = capture.clientWidth
      if (width === 0) {
        return
      }

      const stride = rowHeight + rowGap
      const url = domToSvgDataUrl(source, width, stride)
      rowgroup.style.backgroundImage = `url("${url}")`
      rowgroup.style.backgroundSize = `100% ${stride}px`
      rowgroup.style.backgroundRepeat = 'repeat-y'
    }

    // Initial capture (runs before first paint via useLayoutEffect)
    applyBackground()

    // Re-capture when container width changes (window resize).
    // Height changes (from totalCount) are ignored via width guard.
    let lastWidth = rowgroup.clientWidth
    const resizeObs = new ResizeObserver(() => {
      const w = rowgroup.clientWidth
      if (w !== lastWidth) {
        lastWidth = w
        applyBackground()
      }
    })
    resizeObs.observe(rowgroup)

    return () => {
      resizeObs.disconnect()
      rowgroup.style.backgroundImage = ''
      rowgroup.style.backgroundSize = ''
      rowgroup.style.backgroundRepeat = ''
    }
    // gridTemplate changes after column resize (mouseup), not during drag
  }, [rowHeight, rowGap, hasSkeletonSlot, gridTemplate])

  // Recalculate on totalCount/rowHeight changes
  useEffect(() => {
    const range = computeRange()
    if (range) {
      setVisibleRange(range)
    }
    const shift = computeShift()
    if (shift !== null) {
      setScrollShift(shift)
    }
  }, [computeRange, computeShift])

  // Recalculate when the scroll container is resized (e.g. browser
  // height change).  A resize doesn't fire a scroll event, so the
  // visible range would go stale without this.
  useEffect(() => {
    const el = scrollRef.current
    if (!el) {
      return
    }

    const observer = new ResizeObserver(() => {
      const range = computeRange()
      if (range) {
        setVisibleRange(range)
      }
      const shift = computeShift()
      if (shift !== null) {
        setScrollShift(shift)
      }
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [computeRange, computeShift])

  // Notify consumer when visible range changes
  useEffect(() => {
    onRangeChange?.(visibleRange)
  }, [visibleRange, onRangeChange])

  // ── Column resize ──────────────────────────────────────────────
  const handleResizeMouseDown = useCallback(
    (columnIndex: number, e: React.MouseEvent) => {
      e.preventDefault()

      const container = scrollRef.current
      if (!container) {
        return
      }

      const col = columns[columnIndex]
      const headerCells = container.querySelectorAll('[role="columnheader"]')

      // Resolve current pixel width (handles fr columns)
      const startWidth =
        headerCells[columnIndex]?.getBoundingClientRect().width ??
        (typeof col.width === 'number' ? col.width : 100)
      const startX = e.clientX

      const minW = col.minWidth ?? 50
      const maxW = col.maxWidth ?? Infinity

      // Prevent the resized column from pushing the table beyond the container
      const otherColumnsMinWidth = columns.reduce((sum, c, i) => {
        if (i === columnIndex) {
          return sum
        }
        if (typeof c.width === 'number') {
          return sum + c.width
        }
        return sum + (c.minWidth ?? 0)
      }, 0)
      const maxAllowedWidth = container.clientWidth - otherColumnsMinWidth

      let currentWidth = startWidth

      col.onResizeStart?.()

      const prevCursor = document.body.style.cursor
      document.body.style.cursor = 'col-resize'

      const handleMouseMove = (moveEvent: MouseEvent) => {
        const delta = moveEvent.clientX - startX
        currentWidth = Math.min(
          maxW,
          maxAllowedWidth,
          Math.max(minW, startWidth + delta),
        )

        // Only override the dragged column — preserve original values for others
        const template = columns
          .map((c, i) => {
            if (i === columnIndex) {
              return `${currentWidth}px`
            }
            return buildGridTemplate([c])
          })
          .join(' ')
        resizeOverrideRef.current = template
        container.style.setProperty(GRID_VAR, template)
      }

      const handleMouseUp = () => {
        resizeOverrideRef.current = null
        document.body.style.cursor = prevCursor
        document.removeEventListener('mousemove', handleMouseMove)
        document.removeEventListener('mouseup', handleMouseUp)

        // Compute equivalent fr value from other fr columns' pixel widths
        const allCells = container.querySelectorAll('[role="columnheader"]')
        let otherFrPx = 0
        let otherFrUnits = 0
        columns.forEach((c, i) => {
          if (i === columnIndex) {
            return
          }
          if (typeof c.width !== 'number') {
            otherFrPx += allCells[i]?.getBoundingClientRect().width ?? 0
            otherFrUnits +=
              typeof c.width === 'string' ? parseFloat(c.width) || 1 : 1
          }
        })
        const frValue =
          otherFrPx > 0 ? (currentWidth / otherFrPx) * otherFrUnits : 1

        col.onResizeEnd?.(currentWidth, startWidth, frValue)
      }

      document.addEventListener('mousemove', handleMouseMove)
      document.addEventListener('mouseup', handleMouseUp)
    },
    [columns],
  )

  // ── Empty state ────────────────────────────────────────────────
  if (totalCount === 0 && empty) {
    return (
      <div
        role="table"
        aria-label={ariaLabel}
        className={twMerge('flex flex-col overflow-hidden', resolvedClassName)}
        style={{ [GRID_VAR]: gridTemplate, ...resolvedStyle } as CSSProperties}
      >
        {/* Header */}
        <div
          role="rowgroup"
          className={twMerge('sticky top-0 z-10', header?.className)}
        >
          <div
            role="row"
            className="grid items-center"
            style={{
              gridTemplateColumns: GRID_VAR_REF,
            }}
          >
            {columns.map((col, i) => (
              <div
                key={i}
                role="columnheader"
                className={twMerge(
                  'whitespace-nowrap',
                  col.resizable && 'relative',
                  col.className,
                )}
              >
                {col.header}
                {col.resizable && (
                  <ResizeHandle
                    onMouseDown={(e) => handleResizeMouseDown(i, e)}
                  />
                )}
              </div>
            ))}
          </div>
        </div>

        {/* Empty */}
        <div
          key="vtable-empty"
          className={twMerge(
            'grow flex items-center justify-center',
            empty.className,
          )}
        >
          {empty.children}
        </div>
      </div>
    )
  }

  // ── Build visible rows ─────────────────────────────────────────
  const rowStride = rowHeight + rowGap
  const rows: ReactNode[] = []
  const usedKeys = new Set<string>()
  for (let i = visibleRange.start; i < visibleRange.end; i++) {
    // Keyed by what the row shows where the caller can say, by position
    // otherwise. A key that turns up twice in one render (the cache may hold a
    // row on two pages until a refetch settles it) falls back to the position.
    const rowKey = getRowKey?.(i)
    let key = rowKey === undefined ? `row-${i}` : `id-${rowKey}`
    if (usedKeys.has(key)) {
      key = `row-${i}`
    }
    usedKeys.add(key)

    rows.push(
      <RowSlot
        key={key}
        index={i}
        top={i * rowStride + scrollShift}
        rowHeight={rowHeight}
        renderRow={renderRow}
        skeletonRow={skeletonRow}
        tableProps={props}
      />,
    )
  }

  return (
    <>
      <div
        role="table"
        aria-label={ariaLabel}
        aria-rowcount={totalCount}
        ref={scrollRef}
        onScroll={handleScroll}
        className={twMerge('relative overflow-auto', resolvedClassName)}
        style={
          {
            [GRID_VAR]: resizeOverrideRef.current ?? gridTemplate,
            ...resolvedStyle,
          } as CSSProperties
        }
      >
        {/* Header */}
        <div
          role="rowgroup"
          className={twMerge('sticky top-0 z-10', header?.className)}
        >
          <div
            role="row"
            className="grid items-center"
            style={{
              gridTemplateColumns: GRID_VAR_REF,
            }}
          >
            {columns.map((col, i) => (
              <div
                key={i}
                role="columnheader"
                className={twMerge(
                  'whitespace-nowrap',
                  col.resizable && 'relative',
                  col.className,
                )}
              >
                {col.header}
                {col.resizable && (
                  <ResizeHandle
                    onMouseDown={(e) => handleResizeMouseDown(i, e)}
                  />
                )}
              </div>
            ))}
          </div>
        </div>

        {/* Body sentinel + visible rows */}
        <div
          key="vtable-body"
          ref={rowgroupRef}
          role="rowgroup"
          className="relative"
          style={{
            height: bodyHeight,
            // The skeleton background repeats from the top of the body; move
            // it along with the rows when they are shifted.
            backgroundPositionY:
              scrollShift === 0 ? undefined : scrollShift % rowStride,
          }}
        >
          {/* Hidden skeleton row used as capture source for the
              repeating SVG background (visibility: hidden still
              participates in layout so getComputedStyle works). */}
          {skeletonRow && (
            <div
              ref={skeletonCaptureRef}
              aria-hidden
              className="absolute top-0 left-0 w-full invisible pointer-events-none"
            >
              <div
                className={twMerge('grid items-center', skeletonRow.className)}
                style={{
                  height: rowHeight,
                  gridTemplateColumns: GRID_VAR_REF,
                }}
              >
                {skeletonRow.children}
              </div>
            </div>
          )}

          {rows}
        </div>
      </div>

      {/* Footer */}
      {footer && totalCount > 0 && (
        <div className={footer.className}>{footer.children(visibleRange)}</div>
      )}
    </>
  )
}

/* ── Compound export ───────────────────────────────────────────── */

export const VirtualTable = Object.assign(
  forwardRef(VirtualTableInner) as <
    TExtras extends Record<string, unknown> = {},
  >(
    props: VirtualTableProps<TExtras> & {
      ref?: React.Ref<VirtualTableHandle>
    },
  ) => ReactElement | null,
  {
    Header: VirtualTableHeader,
    Column: VirtualTableColumn,
    Body: VirtualTableBody,
    SkeletonRow: VirtualTableSkeletonRow,
    Row: VirtualTableRow,
    Cell: VirtualTableCell,
    Empty: VirtualTableEmpty,
    Footer: VirtualTableFooter,
  },
)
