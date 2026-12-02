// Grid options shared by the UI and the scan engine.
//
// Scans run on Ringscale, which only supports square N×N grids. We offer the
// three smallest sizes to keep Ringscale credit use predictable. Grids are
// still stored as { shape, density } in project.gridSettings so older records and
// the map preview keep working: shape is always 'square' and density is N².

export const GRID_SIZES = [3, 5, 7]
export const DEFAULT_GRID_SIZE = 5

export const GRID_SIZE_OPTIONS = GRID_SIZES.map(size => ({
  size,
  density: size * size,
  label: `${size}×${size} (${size * size} pins)${size === DEFAULT_GRID_SIZE ? ' [Recommended]' : ''}`
}))

/** Snaps any pin count (legacy 20/25/30/35 included) to the nearest supported N×N grid. */
export function gridSizeFromDensity(density) {
  const d = Number(density)
  if (!Number.isFinite(d) || d <= 0) return DEFAULT_GRID_SIZE
  return GRID_SIZES.reduce((best, size) =>
    Math.abs(size * size - d) < Math.abs(best * best - d) ? size : best
  , GRID_SIZES[0])
}

export function isSupportedGridSize(size) {
  return GRID_SIZES.includes(Number(size))
}

/**
 * Normalizes stored grid settings to a supported square grid.
 * Returns the original object's other fields (radius, unit, isMock…) untouched.
 */
export function normalizeGridSettings(settings = {}) {
  const s = settings || {}
  const size = isSupportedGridSize(s.gridSize) ? Number(s.gridSize) : gridSizeFromDensity(s.density)
  return { ...s, shape: 'square', gridSize: size, density: size * size }
}
