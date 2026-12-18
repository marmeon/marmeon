import { loadUploads } from '@marmeon/http/client/adapter';
import type { Upload } from '@marmeon/http/page';
import { useCallback, useEffect, useRef, type InputHTMLAttributes } from 'react';
import { useRouterContext } from './app.tsx';
import { latestData, type FormField, type UploadFieldKind } from './use-form.ts';

/**
 * Uploads `file` for an upload field — what `<FileInput>` does when a file is chosen, for a drop zone or a cropped
 * image of your own: `const send = useUpload(form.field('avatar'))`, then `send(file)`. The field's value becomes the
 * {@link Upload}; a file chosen while one is on its way replaces it. A list field (its value a list: `photos: []`) gets the
 * upload added instead, and its `cancel()` takes it out again. See docs/forms.md#uploads and docs/forms.md#several-files.
 */
export function useUpload(field: FormField): (file: File) => Promise<void> {
  const navigator = useRouterContext().navigator();
  const { form, name } = field;

  return useCallback(
    async (file: File) => {
      if (!navigator) return; // no uploads while rendering on the server
      const feature = await navigator.load(loadUploads);
      const current = () => latestData(form)[name];
      const start = (onChange: (upload: Upload | null) => void) =>
        feature.start({ method: form.method, url: form.url, field: name, file, onChange });

      if (!Array.isArray(current())) {
        (current() as Upload | null | undefined)?.cancel?.();
        form.set(
          name,
          start((upload) => form.set(name, upload)),
        );

        return;
      }

      // A list: each change replaces this upload's own item, from the newest list (other uploads change it meanwhile).
      let shown: Upload | undefined;
      const upload = start((next) => {
        const list = current();
        const index = Array.isArray(list) ? list.indexOf(shown) : -1;

        // Taken out of the form (a reset, another list): an upload nobody sends any more stops.
        if (!Array.isArray(list) || index === -1) return void next?.cancel();
        shown = next ?? undefined;
        form.set(name, next ? list.with(index, next) : list.toSpliced(index, 1));
      });

      shown = upload;
      form.set(name, [...(current() as unknown[]), upload]);
    },
    [navigator, form, name],
  );
}

/** The props of {@link FileInput}: the upload `field` of a route form, plus the attributes of an `<input>`. */
export interface FileInputProps<Kind extends UploadFieldKind = UploadFieldKind> extends Omit<
  InputHTMLAttributes<HTMLInputElement>,
  'type' | 'value' | 'defaultValue' | 'onChange' | 'multiple' | 'name'
> {
  /** The upload field of a route form: `form.field('avatar')` (its rule is `upload()`, or `r.array(upload())` for a list). */
  readonly field: FormField<Kind>;
  /**
   * Several files at a time, each its own upload — for a list field only: `r.array(upload(…))` in the request schema, `[]` in
   * `useForm`. On a field that holds one file it is a type error, and it throws (`docs/forms.md#several-files`).
   */
  readonly multiple?: [Kind] extends ['list'] ? boolean : false;
  /** After a file was chosen (its upload has started) — once for each file. */
  readonly onChange?: (file: File) => void;
}

/** What a list field holds: the uploads, with what a reset or an app put in beside them. */
const uploadsOf = (value: unknown): (Upload | null | undefined)[] =>
  Array.isArray(value) ? (value as (Upload | null | undefined)[]) : [value as Upload | null | undefined];

/**
 * A file input for an upload field: a chosen file is uploaded at once, and the field holds the
 * {@link Upload} (`progress`, `preview`, `error`, `cancel()`). The form then sends the token, never the file. With `multiple`, on a
 * list field, each chosen file is added as an upload of its own. A file still on its way when the input goes is cancelled. See
 * docs/forms.md#uploads.
 */
export function FileInput<Kind extends UploadFieldKind = UploadFieldKind>({
  field,
  onChange,
  multiple,
  ...attributes
}: FileInputProps<Kind>) {
  const navigator = useRouterContext().navigator();
  const send = useUpload(field);
  const element = useRef<HTMLInputElement>(null);
  const value = field.form.data[field.name];
  const list = Array.isArray(value);
  const current = useRef(value);

  current.current = value;
  if (multiple && !list)
    throw new TypeError(
      `<FileInput multiple> needs a list field: give "${field.name}" r.array(upload(…)) in the request schema and [] in useForm (docs/forms.md#several-files).`,
    );

  // Fetch the code while the input is on screen — before anyone chooses a file.
  useEffect(() => void navigator?.load(loadUploads).catch(() => undefined), [navigator]);
  // Cancelled or sent (the field is empty again): the input forgets its file, so choosing the same one again uploads it.
  useEffect(() => {
    if (!value && element.current) element.current.value = '';
  }, [value]);
  // An upload still on its way when the input goes is not finished for nobody.
  useEffect(
    () => () => {
      for (const upload of uploadsOf(current.current)) if (upload?.uploading) upload.cancel();
    },
    [],
  );

  return (
    <input
      {...attributes}
      ref={element}
      type="file"
      multiple={multiple}
      onChange={(event) => {
        const files = [...(event.target.files ?? [])];

        // A list keeps its files in the field: the input forgets them, so the same file can be added again.
        if (list) event.target.value = '';
        for (const file of list ? files : files.slice(0, 1)) {
          void send(file);
          onChange?.(file);
        }
      }}
    />
  );
}
