// The camera slug rule, duplicated from apps/api/src/camera.ts on purpose: the
// web app may only import TYPES from the API (docs/ARCHITECTURE.md#the-api-surface).
// The API re-checks every slug, so a drift here costs a form error, not a bad
// camera.
//
// A slug is a MediaMTX path name and a directory under recordings/, and it
// cannot change once the camera has history - hence lowercase letters and
// digits only, starting with a letter.
export const SLUG = /^[a-z][a-z0-9]*$/

/** A slug suggested from a camera's name: "Gudang Belakang 2" -> "gudangbelakang2". */
export function slugify(name: string): string {
  return name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .replace(/^[0-9]+/, '')
    .slice(0, 64)
}
