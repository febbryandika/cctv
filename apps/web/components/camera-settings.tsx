'use client'

import { useMutation, useQueryClient } from '@tanstack/react-query'
import { MoreHorizontalIcon, PlusIcon } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { CameraFormDialog } from '@/components/camera-form-dialog'
import { Mono, Row, Section } from '@/components/settings-section'
import { StatusDot } from '@/components/status-pill'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { api, type CameraSetting } from '@/lib/api'
import { useCameras, useCameraSettings } from '@/lib/queries'

// Which dialog, for which camera (null = add), and whether it is open. Closing
// flips `open` and keeps the rest, so a dialog animating out still shows the
// camera it was about instead of flashing to an empty title. One piece of
// state, so two dialogs can never be open at once.
type DialogState = {
  dialog: 'form' | 'delete'
  camera: CameraSetting | null
  open: boolean
}

const CLOSED: DialogState = { dialog: 'form', camera: null, open: false }

/** The camera list on Settings: add, edit, enable/disable and delete. */
export function CameraSettings() {
  const settings = useCameraSettings()
  const status = useCameras()
  const [state, setState] = useState<DialogState>(CLOSED)

  function handleAdd() {
    setState({ dialog: 'form', camera: null, open: true })
  }

  function handleOpen(dialog: DialogState['dialog'], camera: CameraSetting) {
    setState({ dialog, camera, open: true })
  }

  function handleClose() {
    setState((current) => ({ ...current, open: false }))
  }

  function handleFormOpenChange(next: boolean) {
    if (!next) handleClose()
  }

  const onlineBySlug = new Map(
    (status.data?.cameras ?? []).map((camera) => [camera.slug, camera.online]),
  )

  return (
    <Section
      title="Cameras"
      blurb={
        <>
          Added here and stored in the database, with stream URLs encrypted. A stream URL carries
          the camera&apos;s password, so after saving it is only ever shown masked.
        </>
      }
      action={
        <Button size="sm" onClick={handleAdd} disabled={!settings.data}>
          <PlusIcon aria-hidden />
          Add camera
        </Button>
      }
    >
      {settings.isPending ? (
        <div className="flex flex-col gap-2 px-4 py-3.5">
          <Skeleton className="h-10 rounded-md" />
          <Skeleton className="h-10 rounded-md" />
        </div>
      ) : settings.isError ? (
        <p className="text-muted-foreground px-4 py-3.5 text-sm">
          Could not load the cameras from the API.
        </p>
      ) : settings.data.cameras.length === 0 ? (
        <p className="text-muted-foreground px-4 py-3.5 text-sm leading-relaxed">
          No cameras yet. Add the first one — or run <Mono>bun run db:seed -- --demo-camera</Mono>{' '}
          for a test feed.
        </p>
      ) : (
        <ul>
          {settings.data.cameras.map((camera) => (
            <CameraRow
              key={camera.slug}
              camera={camera}
              online={onlineBySlug.get(camera.slug) ?? false}
              onOpen={handleOpen}
            />
          ))}
        </ul>
      )}

      <CameraFormDialog
        open={state.open && state.dialog === 'form'}
        onOpenChange={handleFormOpenChange}
        camera={state.dialog === 'form' ? state.camera : null}
        defaultRetention={settings.data?.recordDeleteAfter ?? '168h'}
      />
      <DeleteCameraDialog
        open={state.open && state.dialog === 'delete'}
        camera={state.dialog === 'delete' ? state.camera : null}
        onClose={handleClose}
      />
    </Section>
  )
}

function useCameraPatch() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async ({ slug, enabled }: { slug: string; enabled: boolean }) => {
      const res = await api.cameras[':slug'].$patch({ param: { slug }, json: { enabled } })
      if (!res.ok) throw new Error(`PATCH /cameras/${slug} responded ${res.status}`)
      return res.json()
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['cameras'] }),
    onError: () => toast.error('Could not change the camera. Nothing was saved.'),
  })
}

function CameraRow({
  camera,
  online,
  onOpen,
}: {
  camera: CameraSetting
  online: boolean
  onOpen: (dialog: DialogState['dialog'], camera: CameraSetting) => void
}) {
  const patch = useCameraPatch()

  function handleEnabled(enabled: boolean) {
    patch.mutate({ slug: camera.slug, enabled })
  }

  function handleEdit() {
    onOpen('form', camera)
  }

  function handleDelete() {
    onOpen('delete', camera)
  }

  return (
    <li className="flex items-center gap-3 border-b px-4 py-3 last:border-b-0">
      <span className="shrink-0">
        <StatusDot online={camera.enabled && online} />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <span className="truncate text-[13px] font-medium">{camera.name}</span>
          <Mono>{camera.slug}</Mono>
        </div>
        <CameraSource camera={camera} />
      </div>
      <Switch
        checked={camera.enabled}
        onCheckedChange={handleEnabled}
        disabled={patch.isPending}
        aria-label={camera.enabled ? `Disable ${camera.name}` : `Enable ${camera.name}`}
      />
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            className="size-7"
            aria-label={`${camera.name} actions`}
          >
            <MoreHorizontalIcon aria-hidden />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={handleEdit}>Edit</DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onSelect={handleDelete}>
            Delete…
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </li>
  )
}

function CameraSource({ camera }: { camera: CameraSetting }) {
  if (camera.kind === 'unreadable') {
    return (
      <div className="text-destructive mt-0.5 text-[11px]">
        Stream URLs do not decrypt with this server&apos;s CAMERA_ENCRYPTION_KEY — edit the camera
        to enter them again.
      </div>
    )
  }

  return (
    <div className="text-muted-foreground mt-0.5 truncate font-mono text-[11px]">
      {camera.kind === 'publisher' ? 'Publisher — fed by a test stream' : camera.main}
    </div>
  )
}

/**
 * Deleting a camera deletes its up/down history and its daily coverage with it
 * (ON DELETE CASCADE) - the record that is meant to outlive the footage. So the
 * dialog says so, and offers Disable, which keeps everything and only stops the
 * camera being pulled.
 */
function DeleteCameraDialog({
  open,
  camera,
  onClose,
}: {
  open: boolean
  camera: CameraSetting | null
  onClose: () => void
}) {
  const queryClient = useQueryClient()
  const patch = useCameraPatch()

  const remove = useMutation({
    mutationFn: async (slug: string) => {
      const res = await api.cameras[':slug'].$delete({ param: { slug } })
      if (!res.ok) throw new Error(`DELETE /cameras/${slug} responded ${res.status}`)
      return res.json()
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['cameras'] })
      toast.success(`${camera?.name ?? 'Camera'} deleted`)
      onClose()
    },
    onError: () => toast.error('Could not delete the camera.'),
  })

  function handleOpenChange(next: boolean) {
    if (!next) onClose()
  }

  function handleDisable() {
    if (camera) patch.mutate({ slug: camera.slug, enabled: false })
    onClose()
  }

  function handleDelete(event: React.MouseEvent) {
    // Kept open until the request settles, so a failure is not hidden behind
    // a dialog that already closed.
    event.preventDefault()
    if (camera) remove.mutate(camera.slug)
  }

  return (
    <AlertDialog open={open} onOpenChange={handleOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete {camera?.name}?</AlertDialogTitle>
          <AlertDialogDescription>
            Its up/down history and daily coverage are deleted with it, and cannot be brought back.
            Footage already on disk is left where it is. Disabling keeps everything and only stops
            the camera being pulled.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          {camera?.enabled ? (
            <Button variant="outline" onClick={handleDisable}>
              Disable instead
            </Button>
          ) : null}
          <AlertDialogAction
            variant="destructive"
            onClick={handleDelete}
            disabled={remove.isPending}
          >
            {remove.isPending ? 'Deleting…' : 'Delete'}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

/** The retention and recording rows, read from the API rather than a constant. */
export function RecordingRows() {
  const { data } = useCameraSettings()

  return (
    <>
      <Row
        label="Recording"
        detail="RECORDING_ENABLED in the API's .env. Off means live view only: nothing is written to disk."
        value={data === undefined ? '—' : data.recording ? 'On · continuous' : 'Off'}
      />
      <Row
        label="Delete after"
        detail="RECORD_DELETE_AFTER, for every camera without its own retention. MediaMTX deletes oldest-first, so exactly one day is half-erased at any moment."
        value={<Mono>{data?.recordDeleteAfter ?? '—'}</Mono>}
      />
    </>
  )
}
