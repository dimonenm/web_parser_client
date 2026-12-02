'use client'

import { MouseEvent, useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import styles from '@/app/page.module.css'

const HINT_DEFAULT = 'Средняя кнопка — сохранить · Esc — закрыть'

const EXT_BY_MIME: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/pjpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
}

// натуральный размер файла в пикселях
type TImageSize = { w: number; h: number }

// ===== Ленивое появление плиток =====
// <img> создаём только когда плитка подходит к вьюпорту: при тысячах постов
// это бережёт и DOM, и сеть. Порог один для всех, поэтому наблюдатель один
// на модуль, а не тысяча экземпляров.
type TRevealListener = (visible: boolean) => void

const revealListeners = new Map<Element, TRevealListener>()
let revealObserver: IntersectionObserver | null = null

const getRevealObserver = (): IntersectionObserver | null => {
  if (typeof window === 'undefined' || !('IntersectionObserver' in window)) {
    return null
  }

  if (!revealObserver) {
    revealObserver = new IntersectionObserver(
      entries => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue
          revealListeners.get(entry.target)?.(true)
          // разрядили плитку — дальше за ней не следим
          revealListeners.delete(entry.target)
          revealObserver?.unobserve(entry.target)
        }
      },
      // захватываем 400px снизу, чтобы картинки успевали подгрузиться к скроллу
      { rootMargin: '0px 0px 400px' },
    )
  }

  return revealObserver
}

// callback ref вместо useEffect: узел в DOM появляется и меняется (заглушка →
// <img>) между рендерами, а подписку нужно вешать ровно на текущий узел
const useRevealOnScroll = () => {
  const [revealed, setRevealed] = useState(false)
  const nodeRef = useRef<HTMLElement | null>(null)

  const setNode = useCallback(
    (node: HTMLElement | null) => {
      const prev = nodeRef.current

      if (prev && prev !== node) {
        revealListeners.delete(prev)
        getRevealObserver()?.unobserve(prev)
      }

      nodeRef.current = node
      if (!node || revealed) return

      // уже наблюдаем — не дублируем
      if (revealListeners.has(node)) return

      const io = getRevealObserver()
      if (!io) {
        setRevealed(true) // браузер без IntersectionObserver — грузим сразу
        return
      }

      revealListeners.set(node, setRevealed)
      io.observe(node)
    },
    [revealed],
  )

  return { setNode, revealed }
}

// <a download> игнорируется для cross-origin, поэтому качаем через blob
function triggerDownload(href: string, name: string): void {
  const a = document.createElement('a')
  a.href = href
  a.download = name
  document.body.appendChild(a)
  a.click()
  a.remove()
}

function fileNameFromUrl(url: string, mime = ''): string {
  const path = url.split('?')[0].split('#')[0]
  const base = path.slice(path.lastIndexOf('/') + 1) || 'instagram'
  return /\.[a-z0-9]{2,5}$/i.test(base)
    ? base
    : `${base}.${EXT_BY_MIME[mime.split(';')[0].trim()] ?? 'jpg'}`
}

export function GalleryImage({
  src,
  alt,
  postIndex,
  imageIndex,
  focusKey,
  onClick,
  onClose,
}: {
  src: string
  alt: string
  postIndex: number
  imageIndex: number
  focusKey: string | null
  onClick?: () => void
  onClose?: () => void
}) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null)
  const [opened, setOpened] = useState(false)
  const [hint, setHint] = useState(HINT_DEFAULT)
  // становится известен только после загрузки картинки
  const [naturalSize, setNaturalSize] = useState<TImageSize | null>(null)

  const { setNode, revealed } = useRevealOnScroll()

  // синхронизируем открытость лайтбокса с единым ключом фокуса из родителя
  useEffect(() => {
    const key = `${postIndex}-${imageIndex}`
    if (focusKey === key) {
      setOpened(true)
    } else if (opened) {
      setOpened(false)
    }
  }, [focusKey, postIndex, imageIndex, opened])

  const hintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const showHint = useCallback((text: string, ms = 2000) => {
    setHint(text)
    if (hintTimerRef.current) clearTimeout(hintTimerRef.current)
    hintTimerRef.current = setTimeout(() => setHint(HINT_DEFAULT), ms)
  }, [])

  useEffect(
    () => () => {
      if (hintTimerRef.current) clearTimeout(hintTimerRef.current)
    },
    [],
  )

  const close = useCallback(() => {
    setOpened(false)
    setHint(HINT_DEFAULT)
    onClose?.() // очищаем focusKey в родительском компоненте
  }, [onClose])

  // фон страницы не должен скроллиться, когда открыт лайтбокс
  useEffect(() => {
    if (!opened) return
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = prev
    }
  }, [opened])

  // Esc — закрываем
  useEffect(() => {
    if (!opened) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.stopPropagation()
      close()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [opened, close])

  const saveToDisk = async () => {
    showHint('Сохраняем…', 6000)

    try {
      const response = await fetch(src, {
        mode: 'cors',
        referrerPolicy: 'no-referrer',
      })
      if (!response.ok) throw new Error(String(response.status))

      const blob = await response.blob()
      const url = URL.createObjectURL(blob)
      triggerDownload(url, fileNameFromUrl(src, blob.type))
      setTimeout(() => URL.revokeObjectURL(url), 10_000)

      showHint('Сохранено')
    } catch {
      // CORS не пустил — открываем в новой вкладке, там сохраняют вручную
      window.open(src, '_blank', 'noopener')
      showHint('Скачивание заблокировано CORS — открыли в новой вкладке', 4000)
    }
  }

  // средняя кнопка — сохранение на диск
  const handleImgMouseDown = (e: MouseEvent<HTMLImageElement>) => {
    if (e.button !== 1) return
    // иначе Chrome/Firefox включают режим панорамирования
    e.preventDefault()
    e.stopPropagation()
    void saveToDisk()
  }

  // сломанная картинка
  if (!src || failedSrc === src) {
    return (
      <div
        ref={setNode}
        className={`${styles.image} ${styles.image_broken}`}
        onClick={() => onClick?.()}
      >
        ⚠
      </div>
    )
  }

  // плитка ещё далеко — серая ячейка того же размера, чтобы сетка не прыгала
  if (!revealed) {
    return (
      <div
        ref={setNode}
        className={styles.image}
        aria-hidden
        onClick={() => onClick?.()}
      />
    )
  }

  return (
    <>
      {/* обёртка нужна, чтобы повесить бейдж с размером в угол плитки */}
      <span className={styles.image_wrap}>
        <img
          ref={setNode}
          className={styles.image}
          src={src}
          alt={alt}
          title='Клик — открыть'
          loading='lazy'
          decoding='async'
          referrerPolicy='no-referrer'
          draggable={false}
          onClick={e => {
            e.preventDefault()
            e.stopPropagation()
            onClick?.()
          }}
          onLoad={e => {
            const { naturalWidth, naturalHeight } = e.currentTarget
            if (naturalWidth && naturalHeight) {
              setNaturalSize({ w: naturalWidth, h: naturalHeight })
            }
          }}
          onError={() => setFailedSrc(src)}
        />

        {naturalSize && (
          <span className={styles.image_size}>
            {naturalSize.w}×{naturalSize.h}
          </span>
        )}
      </span>

      {opened &&
        createPortal(
          <div
            className={styles.lightbox}
            role='dialog'
            aria-label={alt}
            onClick={close}
          >
            <div className={styles.lightbox_stage}>
              <img
                className={styles.lightbox_img}
                src={src}
                alt={alt}
                title='Средняя кнопка — сохранить · Esc — закрыть'
                referrerPolicy='no-referrer'
                draggable={false}
                onMouseDown={handleImgMouseDown}
                onError={() => {
                  setFailedSrc(src)
                  close()
                }}
              />
            </div>

            <button
              className={styles.lightbox_close}
              onClick={e => {
                e.stopPropagation()
                close()
              }}
              aria-label='Закрыть'
            >
              ✕
            </button>

            <span
              className={styles.lightbox_hint}
              onClick={e => e.stopPropagation()}
            >
              {hint}
            </span>
          </div>,
          document.body,
        )}
    </>
  )
}
