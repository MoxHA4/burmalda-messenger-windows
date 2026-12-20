import { BurmaldaError } from './language'

export async function clipboardImages(): Promise<File[]> {
  if (window.burmaldaDesktop?.pasteImage) {
    const image = await window.burmaldaDesktop.pasteImage().catch(() => null)
    if (image?.tooLarge) throw new BurmaldaError('Изображение слишком большое. Выберите файл с устройства.')
    if (!image?.bytes) throw new BurmaldaError('В буфере обмена нет изображения. Нажмите Ctrl+V или выберите файл.')
    return [new File([image.bytes], 'clipboard.png', { type: 'image/png' })]
  }
  if (!navigator.clipboard?.read) throw new BurmaldaError('Буфер обмена недоступен. Выберите изображение с устройства.')
  try {
    const items = await navigator.clipboard.read()
    const files: File[] = []
    for (const item of items) {
      const type = item.types.find(value => ['image/png', 'image/jpeg', 'image/webp'].includes(value))
      if (type) {
        files.push(new File(
          [await item.getType(type)],
          `clipboard-${files.length + 1}.${type.split('/')[1]}`,
          { type },
        ))
      }
    }
    if (!files.length) throw new BurmaldaError('В буфере обмена нет картинки PNG, JPEG или WebP.')
    return files
  } catch (error) {
    if (error instanceof BurmaldaError) throw error
    throw new BurmaldaError('Не удалось прочитать буфер обмена. Разрешите доступ или выберите файл с устройства.')
  }
}
