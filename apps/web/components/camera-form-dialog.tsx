'use client'

import { useMutation, useQueryClient } from '@tanstack/react-query'
import type { InferRequestType } from 'hono/client'
import { useId, useState, type FormEvent } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { api, type CameraSetting } from '@/lib/api'
import { SLUG, slugify } from '@/lib/slug'

type Kind = 'rtsp' | 'publisher'
type PatchBody = InferRequestType<(typeof api.cameras)[':slug']['$patch']>['json']

type Fields = { name: string; kind: Kind; main: string; sub: string; retention: string }

// Mirrors the API's validators, so the browser catches a typo before the round
// trip. The API checks again either way.
const RTSP_PATTERN = 'rtsps?://\\S+'
const DURATION_PATTERN = '\\d+[smh]'

class SaveError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    readonly detail: string | null,
  ) {
    super(`save failed: ${status} ${code ?? ''}`)
  }
}

async function readResult(res: Response): Promise<{ synced: boolean }> {
  const body: unknown = await res.json().catch(() => null)
  const record = (body ?? {}) as { error?: unknown; detail?: unknown; synced?: unknown }
  if (!res.ok) {
    throw new SaveError(
      res.status,
      typeof record.error === 'string' ? record.error : null,
      typeof record.detail === 'string' ? record.detail : null,
    )
  }
  return { synced: record.synced === true }
}

/** Only what changed. URLs left empty are kept - the browser never had them. */
function patchFor(camera: CameraSetting, fields: Fields): PatchBody {
  const json: PatchBody = {}
  const name = fields.name.trim()
  if (name !== camera.name) json.name = name

  if (fields.kind === 'publisher' && camera.kind !== 'publisher') {
    json.source = { kind: 'publisher' }
  } else if (fields.kind === 'rtsp' && (camera.kind !== 'rtsp' || fields.main || fields.sub)) {
    json.source = {
      kind: 'rtsp',
      ...(fields.main ? { main: fields.main } : {}),
      ...(fields.sub ? { sub: fields.sub } : {}),
    }
  }

  const retention = fields.retention.trim() || null
  if (retention !== camera.recordDeleteAfter) json.recordDeleteAfter = retention
  return json
}

function messageFor(error: unknown): { field: 'slug' | 'urls' | null; text: string } {
  if (!(error instanceof SaveError)) {
    return { field: null, text: 'Could not reach the API. Nothing was saved.' }
  }
  switch (error.code) {
    case 'slug_taken':
      return { field: 'slug', text: 'Another camera already uses this slug.' }
    case 'urls_required':
      return { field: 'urls', text: 'Enter both URLs when switching away from Publisher.' }
    case 'mediamtx_rejected':
      return {
        field: null,
        text: `MediaMTX refused this camera${error.detail ? `: ${error.detail}` : ''}. Nothing was saved.`,
      }
    default:
      return {
        field: null,
        text: `The API refused the change (${error.status}). Check the fields.`,
      }
  }
}

/**
 * Add a camera, or edit one. `camera` null means add.
 *
 * The form is remounted every time the dialog opens (keyed by slug), so it
 * always starts from the camera as it is now rather than from the last edit.
 */
export function CameraFormDialog({
  camera,
  open,
  onOpenChange,
  defaultRetention,
}: {
  camera: CameraSetting | null
  open: boolean
  onOpenChange: (open: boolean) => void
  defaultRetention: string
}) {
  function handleDone() {
    onOpenChange(false)
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <CameraForm
          key={camera?.slug ?? 'new'}
          camera={camera}
          defaultRetention={defaultRetention}
          onDone={handleDone}
        />
      </DialogContent>
    </Dialog>
  )
}

function CameraForm({
  camera,
  defaultRetention,
  onDone,
}: {
  camera: CameraSetting | null
  defaultRetention: string
  onDone: () => void
}) {
  const id = useId()
  const queryClient = useQueryClient()
  const creating = camera === null

  const [fields, setFields] = useState<Fields>({
    name: camera?.name ?? '',
    // An unreadable camera (its URLs no longer decrypt) is fixed by entering
    // the URLs again, so it opens on RTSP with both fields required.
    kind: camera?.kind === 'publisher' ? 'publisher' : 'rtsp',
    main: '',
    sub: '',
    retention: camera?.recordDeleteAfter ?? '',
  })
  // The slug follows the name until the operator types one of their own.
  const [typedSlug, setTypedSlug] = useState<string | null>(null)
  const slug = camera?.slug ?? typedSlug ?? slugify(fields.name)
  const slugInvalid = creating && slug !== '' && !SLUG.test(slug)

  const save = useMutation({
    mutationFn: async () => {
      if (creating) {
        const res = await api.cameras.$post({
          json: {
            slug,
            name: fields.name.trim(),
            source:
              fields.kind === 'rtsp'
                ? { kind: 'rtsp', main: fields.main, sub: fields.sub }
                : { kind: 'publisher' },
            recordDeleteAfter: fields.retention.trim() || null,
          },
        })
        return readResult(res)
      }

      const json = patchFor(camera, fields)
      if (Object.keys(json).length === 0) return { synced: true }
      const res = await api.cameras[':slug'].$patch({ param: { slug: camera.slug }, json })
      return readResult(res)
    },
    onSuccess: async ({ synced }) => {
      await queryClient.invalidateQueries({ queryKey: ['cameras'] })
      if (synced) toast.success(creating ? `${fields.name.trim()} added` : 'Camera saved')
      else
        toast.warning(
          'Saved, but MediaMTX is not reachable. The camera is pushed to it as soon as it is.',
        )
      onDone()
    },
  })

  const failure = save.isError ? messageFor(save.error) : null
  // Switching an existing Publisher camera to RTSP needs both URLs; editing an
  // RTSP camera keeps whichever URL is left empty.
  const urlsRequired = fields.kind === 'rtsp' && camera?.kind !== 'rtsp'

  function update<K extends keyof Fields>(key: K, value: Fields[K]) {
    setFields((current) => ({ ...current, [key]: value }))
  }

  function handleName(event: React.ChangeEvent<HTMLInputElement>) {
    update('name', event.target.value)
  }

  function handleSlug(event: React.ChangeEvent<HTMLInputElement>) {
    setTypedSlug(event.target.value)
  }

  function handleKind(value: string) {
    update('kind', value as Kind)
  }

  function handleMain(event: React.ChangeEvent<HTMLInputElement>) {
    update('main', event.target.value.trim())
  }

  function handleSub(event: React.ChangeEvent<HTMLInputElement>) {
    update('sub', event.target.value.trim())
  }

  function handleRetention(event: React.ChangeEvent<HTMLInputElement>) {
    update('retention', event.target.value)
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (slugInvalid) return
    save.mutate()
  }

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-5">
      <DialogHeader>
        <DialogTitle>{creating ? 'Add camera' : `Edit ${camera.name}`}</DialogTitle>
        <DialogDescription>
          Stream URLs are stored encrypted and never shown again in full. They reach MediaMTX as
          soon as you save — no restart.
        </DialogDescription>
      </DialogHeader>

      <div className="grid gap-1.5">
        <Label htmlFor={`${id}-name`}>Name</Label>
        <Input
          id={`${id}-name`}
          value={fields.name}
          onChange={handleName}
          required
          maxLength={100}
          autoComplete="off"
          placeholder="Gudang belakang"
        />
      </div>

      <div className="grid gap-1.5">
        <Label htmlFor={`${id}-slug`}>Slug</Label>
        <Input
          id={`${id}-slug`}
          value={slug}
          onChange={handleSlug}
          readOnly={!creating}
          required
          maxLength={64}
          pattern="[a-z][a-z0-9]*"
          autoComplete="off"
          spellCheck={false}
          className="font-mono"
          aria-invalid={slugInvalid || failure?.field === 'slug'}
          aria-describedby={`${id}-slug-help`}
        />
        <p id={`${id}-slug-help`} className="text-muted-foreground text-xs leading-relaxed">
          {creating
            ? 'Lowercase letters and digits, starting with a letter. It names the recordings folder and the stream, and cannot change later.'
            : 'Fixed once a camera exists: its recordings and history are filed under it.'}
          {slugInvalid ? (
            <span className="text-destructive block">
              Only lowercase letters and digits, starting with a letter.
            </span>
          ) : null}
          {failure?.field === 'slug' ? (
            <span className="text-destructive block">{failure.text}</span>
          ) : null}
        </p>
      </div>

      <fieldset className="grid gap-2.5">
        <legend className="mb-2 text-sm font-medium">Source</legend>
        <RadioGroup value={fields.kind} onValueChange={handleKind}>
          <div className="flex items-start gap-2.5">
            <RadioGroupItem id={`${id}-rtsp`} value="rtsp" className="mt-0.5" />
            <Label htmlFor={`${id}-rtsp`} className="flex-col items-start gap-0.5 font-normal">
              <span className="font-medium">RTSP camera</span>
              <span className="text-muted-foreground text-xs">MediaMTX pulls the camera.</span>
            </Label>
          </div>
          <div className="flex items-start gap-2.5">
            <RadioGroupItem id={`${id}-publisher`} value="publisher" className="mt-0.5" />
            <Label htmlFor={`${id}-publisher`} className="flex-col items-start gap-0.5 font-normal">
              <span className="font-medium">Publisher (test feed)</span>
              <span className="text-muted-foreground text-xs">
                Something pushes into this path, e.g.{' '}
                <code className="font-mono">docker compose --profile fake up -d</code> feeds{' '}
                <code className="font-mono">yard</code>.
              </span>
            </Label>
          </div>
        </RadioGroup>
      </fieldset>

      {fields.kind === 'rtsp' ? (
        <div className="grid gap-4">
          <UrlField
            id={`${id}-main`}
            label="Main stream URL"
            hint="Recorded when recording is on."
            value={fields.main}
            onChange={handleMain}
            required={creating || urlsRequired}
            current={camera?.main ?? null}
            invalid={failure?.field === 'urls'}
          />
          <UrlField
            id={`${id}-sub`}
            label="Sub-stream URL"
            hint="Live view only, H.264 and low bitrate."
            value={fields.sub}
            onChange={handleSub}
            required={creating || urlsRequired}
            current={camera?.sub ?? null}
            invalid={failure?.field === 'urls'}
          />
          <p className="text-muted-foreground text-xs leading-relaxed">
            Paste what the camera reports rather than guessing a vendor path: enable ONVIF, then ask
            it with <span className="font-mono">GetStreamUri</span> (ONVIF Device Manager or
            onvif-cli). Cameras of one family can disagree on the URL shape.
          </p>
          {failure?.field === 'urls' ? (
            <p className="text-destructive text-sm">{failure.text}</p>
          ) : null}
        </div>
      ) : null}

      <div className="grid gap-1.5">
        <Label htmlFor={`${id}-retention`}>Retention (optional)</Label>
        <Input
          id={`${id}-retention`}
          value={fields.retention}
          onChange={handleRetention}
          pattern={DURATION_PATTERN}
          placeholder={defaultRetention}
          autoComplete="off"
          spellCheck={false}
          className="font-mono"
          aria-describedby={`${id}-retention-help`}
        />
        <p id={`${id}-retention-help`} className="text-muted-foreground text-xs">
          How long this camera&apos;s footage is kept, e.g. <span className="font-mono">336h</span>.
          Empty uses the server default ({defaultRetention}).
        </p>
      </div>

      {failure && failure.field === null ? (
        <p role="alert" className="text-destructive text-sm">
          {failure.text}
        </p>
      ) : null}

      <DialogFooter>
        <Button type="submit" disabled={save.isPending || slugInvalid}>
          {save.isPending ? 'Saving…' : creating ? 'Add camera' : 'Save'}
        </Button>
      </DialogFooter>
    </form>
  )
}

function UrlField({
  id,
  label,
  hint,
  value,
  onChange,
  required,
  current,
  invalid,
}: {
  id: string
  label: string
  hint: string
  value: string
  onChange: (event: React.ChangeEvent<HTMLInputElement>) => void
  required: boolean
  current: string | null
  invalid: boolean
}) {
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        value={value}
        onChange={onChange}
        required={required}
        pattern={RTSP_PATTERN}
        maxLength={2048}
        inputMode="url"
        // A stream URL carries the camera's password: keep it out of autofill
        // and password-manager prompts.
        autoComplete="off"
        spellCheck={false}
        placeholder={current ?? 'rtsp://user:password@192.168.1.20:554/stream1'}
        className="font-mono text-xs"
        aria-invalid={invalid}
        aria-describedby={`${id}-help`}
      />
      <p id={`${id}-help`} className="text-muted-foreground text-xs">
        {current ? 'Leave empty to keep the current URL. ' : null}
        {hint}
      </p>
    </div>
  )
}
