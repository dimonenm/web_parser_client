'use client'

import { BatchProgress } from '@/components/BatchProgress'
import { useSearchParams } from 'next/navigation'
import {
  ChangeEvent,
  FormEvent,
  Suspense,
  useEffect,
  useRef,
  useState,
} from 'react'
import Link from 'next/link'

import {
  IBatchTask,
  IGalleryItem,
  IPost,
  IStatusData,
  IStatusWatch,
} from '@/interfaces/instagram.interfaces'
import { formatDuration } from '@/utils/format'
import styles from '../page.module.css'

const API = 'http://localhost:3000/instagram'
const POLL_INTERVAL = 2000

const STALL_TIMEOUT = 5 * 60_000
const POLL_TIMEOUT_MAX = 60_000

// бэкенд отдаёт JSON.stringify(posts) — на всякий случай разворачиваем строку
const unwrapJson = (data: unknown): unknown => {
  let value = data
  for (let i = 0; i < 2 && typeof value === 'string'; i++) {
    try {
      value = JSON.parse(value)
    } catch {
      return null
    }
  }
  return value
}

const parsePosts = (data: unknown): IGalleryItem[] => {
  const source = unwrapJson(data)
  const raw = Array.isArray(source)
    ? source
    : (source as { posts?: unknown })?.posts
  if (!Array.isArray(raw)) return []

  return raw
    .filter((item): item is IPost => {
      const post = item as Partial<IPost> | null
      return typeof post?.shortCode === 'string' && post.shortCode.length > 0
    })
    .map((post, index) => ({
      shortCode: post.shortCode,
      type: typeof post.type === 'string' ? post.type : 'p',
      picUrls: Array.isArray(post.picUrls) ? post.picUrls : [],
      index,
    }))
}

// ?id= из URL читаем на рендере: начальное значение поля поиска приходит
// из строки запроса, а не копируется в state эффектом
function InstagramGalleryView() {
  const idFromUrl = useSearchParams().get('id')?.trim() ?? ''

  const [query, setQuery] = useState(idFromUrl)
  const [loading, setLoading] = useState(false)
  const [downloading, setDownloading] = useState(false)
  const [tasks, setTasks] = useState<IBatchTask[]>([])
  const [status, setStatus] = useState<IStatusData | null>(null)
  const [error, setError] = useState('')
  const [resumed, setResumed] = useState(false)

  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const stopWatchRef = useRef<IStatusWatch | null>(null)
  // номер пакетного прогона: Clear или новый поиск останавливает старый цикл файла
  const batchRunRef = useRef(0)

  const updateTask = (taskIndex: number, patch: Partial<IBatchTask>) => {
    setTasks(prev =>
      prev.map(task =>
        task.index === taskIndex ? { ...task, ...patch } : task,
      ),
    )
  }

  // GET {API}/get_posts_status → IStatusData
  const fetchStatus = async (
    signal: AbortSignal,
    username: string,
  ): Promise<IStatusData> => {
    const response = await fetch(`${API}/get_posts_status`, {
      cache: 'no-store',
      signal,
    })
    if (!response.ok) {
      throw new Error(`HTTP error! status: ${response.status}`)
    }

    const data = (await response.json()) as IStatusData
    // прогресс чужого профиля показывать нельзя
    if (data.id === username) setStatus(data)
    return data
  }

  // ===== обработчики =====

  // общий запуск: и из формы, и по ?id=, прилетевшему с главной,
  // и построчный прогон id из файла
  // append=true — дописываем посты к уже показанным, а не затираем галерею
  // taskIndex — номер строки в файле, к которой относится этот запуск
  const loadGallery = async (
    username: string,
    append = false,
    taskIndex?: number,
  ) => {
    if (!username) return

    // одиночный запуск отменяет пакетный прогон файла
    if (taskIndex === undefined) {
      batchRunRef.current += 1
      setTasks([])
    }

    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller

    const taskStartedAt = Date.now()

    if (taskIndex !== undefined) {
      updateTask(taskIndex, { state: 'running', error: null })
    }

    setLoading(true)
    setError('')
    setStatus(null)
    setResumed(false)
    // наш поллинг теперь главный, фоновый наблюдатель не нужен
    stopWatchRef.current?.pause()

    // общий выход с ошибкой: и в текст, и в строку пакетного списка
    let latest: IStatusData | null = null
    const failRun = (message: string) => {
      setError(message)
      if (taskIndex !== undefined) {
        updateTask(taskIndex, {
          state: 'error',
          error: message,
          current: latest?.current ?? 0,
          total: latest?.total ?? 0,
          elapsedMs: latest?.elapsedMs || Date.now() - taskStartedAt,
        })
      }
    }

    try {
      // 1) запускаем основной запрос и НЕ ждём его — бэкенд отдаст JSON,
      //    когда соберёт все посты
      const postsPromise = fetch(
        `${API}/get_all_posts_from_gallary?id=${encodeURIComponent(username)}`,
        { cache: 'no-store', signal: controller.signal },
      ).then(async response => {
        if (!response.ok) {
          throw new Error(`HTTP error! status: ${response.status}`)
        }
        return parsePosts(await response.json()).map(post => ({
          ...post,
          username,
        }))
      })

      // страхуем от unhandled rejection на время поллинга:
      // настоящая ошибка будет достанется через await ниже
      postsPromise.catch(() => undefined)

      let arrived = false
      postsPromise.then(
        () => {
          arrived = true
        },
        () => {
          arrived = true
        },
      )

      // 2) параллельно опрашиваем прогресс. Сбой опроса не должен обрывать
      //    цикл — только уйти в паузу и попробовать снова
      let fails = 0
      // снимок прогресса и момент, когда он в последний раз двигался
      let signature = ''
      let lastProgressAt = Date.now()

      while (!arrived) {
        try {
          const current = await fetchStatus(controller.signal, username)
          fails = 0 // сеть вернулась — сбрасываем паузу

          if (current.id !== username) {
            // сервер перестал обрабатывать наш профиль
            if (latest) {
              failRun(
                'Бэкенд потерял прогон: сервер перезапущен или запущен ' +
                  `другой профиль (${current.id || 'пусто'})`,
              )
              return
            }

            // своего профиля ещё ни разу не увидели — сервер занят другим
            if (Date.now() - lastProgressAt > STALL_TIMEOUT) {
              failRun(
                `Сервер не перехватил прогон ${username}: сейчас обрабатывается ` +
                  `${current.id || 'никто'}`,
              )
              return
            }
          } else {
            latest = current
            if (taskIndex !== undefined) {
              updateTask(taskIndex, {
                current: current.current,
                total: current.total,
                elapsedMs: current.elapsedMs,
              })
            }

            if (!current.running) break // прогон завершён — ждать дальше незачем

            // прогресс = сдвинулась любая из «движущихся» величин
            const nextSignature = `${current.current}:${current.scanned}:${current.round}:${current.lastShortCode ?? ''}`
            if (nextSignature !== signature) {
              signature = nextSignature
              lastProgressAt = Date.now()
            } else if (Date.now() - lastProgressAt > STALL_TIMEOUT) {
              failRun(
                `Прогресс остановился: ${formatDuration(STALL_TIMEOUT)} без изменений ` +
                  `(${current.current} из ${current.total}, раунд ${current.round})`,
              )
              return
            }
          }
        } catch (err) {
          if (controller.signal.aborted) return

          fails++
          // сетевой сбой — не зависание парсера, окно прогресса продлеваем
          lastProgressAt = Date.now()
          console.warn(
            `get_posts_status: сбой #${fails}, продолжаем опрос`,
            err,
          )
          // экспоненциальная пауза 4s → 8s → … но не дольше POLL_TIMEOUT_MAX
          await new Promise(r =>
            setTimeout(
              r,
              Math.min(POLL_INTERVAL * 2 ** fails, POLL_TIMEOUT_MAX),
            ),
          )
          continue
        }

        await new Promise(r => setTimeout(r, POLL_INTERVAL))
        if (controller.signal.aborted) return
      }

      // 3) вот здесь дожидаемся реального ответа с постами
      const posts = await postsPromise

      // после ответа статус уже финальный — забираем его для строки прогресса
      let finalStatus = latest
      if (!controller.signal.aborted) {
        try {
          const data = await fetchStatus(controller.signal, username)
          if (data.id === username) finalStatus = data
        } catch {
          // статус — косметика, ошибку загрузки постов он не отменяет
        }
      }

      if (finalStatus?.error) {
        setError(`Бэкенд: ${finalStatus.error}`)
        if (taskIndex !== undefined) {
          updateTask(taskIndex, {
            state: 'error',
            error: finalStatus.error,
            current: finalStatus.current,
            total: finalStatus.total,
            elapsedMs: finalStatus.elapsedMs || Date.now() - taskStartedAt,
          })
        }
        return
      }

      if (!posts.length) {
        // при пакетном прогоне пустой профиль не должен стирать уже собранное
        if (!append) setError('Бэкенд вернул пустой список постов')
        else console.warn(`Нет постов для: ${username}`)

        if (taskIndex !== undefined) {
          // 0 постов — это не успех: страница профиля не загрузилась
          // (ERR_QUIC_PROTOCOL_ERROR, селектор поста не найден и т.п.)
          const message =
            finalStatus?.error ??
            (finalStatus?.total === 0
              ? 'Профиль не загрузился: 0 постов из 0'
              : `Не собрано ни одного поста из ${finalStatus?.total ?? 0}`)

          updateTask(taskIndex, {
            state: 'error',
            error: message,
            current: 0,
            total: finalStatus?.total ?? 0,
            elapsedMs: finalStatus?.elapsedMs || Date.now() - taskStartedAt,
            postsCount: 0,
          })
        }
        return
      }

      if (taskIndex !== undefined) {
        updateTask(taskIndex, {
          state: 'success',
          current: posts.length,
          total: finalStatus?.total || posts.length,
          elapsedMs: finalStatus?.elapsedMs || Date.now() - taskStartedAt,
          postsCount: posts.length,
        })
      }
    } catch (err) {
      if (controller.signal.aborted) return

      const message =
        err instanceof Error ? err.message : 'Ошибка при загрузке данных'
      setError(message)

      if (taskIndex !== undefined) {
        updateTask(taskIndex, {
          state: 'error',
          error: message,
          elapsedMs: Date.now() - taskStartedAt,
        })
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null
        setLoading(false)
        // прогон наш и закончился — наблюдателю снова можно работать
        stopWatchRef.current?.wake()
      }
    }
  }

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    await loadGallery(query.trim())
  }

  // открываем системный диалог выбора файла
  const handleDownloadFile = () => {
    if (loading) return
    fileInputRef.current?.click()
  }

  const handleClear = () => {
    batchRunRef.current += 1
    // наблюдателя глушим полностью: после Clear прогресс чужого профиля не нужен
    stopWatchRef.current?.stop()
    setResumed(false)
    abortRef.current?.abort()
    abortRef.current = null
    setQuery('')
    setTasks([])
    setStatus(null)
    setError('')
    setLoading(false)
    setDownloading(false)
  }

  // читаем id из файла построчно и прогоняем каждый через loadGallery
  const handleFileChosen = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = '' // сброс, чтобы повторный выбор того же файла снова сработал
    if (!file) return

    setError('')

    try {
      const text = await file.text()
      const ids = text
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean)

      if (!ids.length) throw new Error('В файле нет id')

      const runId = ++batchRunRef.current

      // сразу показываем все строки файла, ещё до старта обработки
      setTasks(
        ids.map((id, i) => ({
          index: i + 1,
          id,
          state: 'pending',
          current: 0,
          total: 0,
          elapsedMs: 0,
          postsCount: 0,
          error: null,
        })),
      )

      setDownloading(true)

      for (let i = 0; i < ids.length; i++) {
        // Clear или новый поиск прервал этот пакетный прогон
        if (batchRunRef.current !== runId) break

        const id = ids[i]
        console.log(`[${i + 1}/${ids.length}] Загружаем: ${id}`)

        setQuery(id)
        await loadGallery(id, i > 0, i + 1)
      }

      console.log('Обработка файла завершена')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось прочитать файл')
    } finally {
      setDownloading(false)
    }
  }

  // /instagram?id=nasa — открываем галерею сразу, без клика по Search
  useEffect(() => {
    if (!idFromUrl) return

    // старт после commit: состояние прогресса приходит из колбэка,
    // а не из тела эффекта, поэтому второго рендера на пустом query нет
    const timer = setTimeout(() => void loadGallery(idFromUrl), 0)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idFromUrl])

  // уход со страницы — отменяем незавершённые запросы
  useEffect(() => () => abortRef.current?.abort(), [])

  // фоновый наблюдатель: перезагрузка страницы не убивает парсер на бэкенде,
  // поэтому допрашиваем get_posts_status и показываем уже идущий прогон,
  // не запуская новый
  useEffect(() => {
    let controller: AbortController | null = null
    let timer: ReturnType<typeof setTimeout> | null = null
    let stopped = false
    // видели ли running: true в этой сессии наблюдения — по нему решаем,
    // наша ли ошибка прилетела в финальном статусе
    let watching = false

    const clearTimer = () => {
      if (timer !== null) clearTimeout(timer)
      timer = null
    }

    const tick = async () => {
      if (stopped) return

      // пользователь сам нажал Search — его поллинг важнее нашего, ждём
      if (abortRef.current) {
        clearTimer()
        timer = setTimeout(tick, POLL_INTERVAL)
        return
      }

      controller = new AbortController()

      try {
        const response = await fetch(`${API}/get_posts_status`, {
          cache: 'no-store',
          signal: controller.signal,
        })
        if (!response.ok) {
          throw new Error(`HTTP error! status: ${response.status}`)
        }

        const data = (await response.json()) as IStatusData
        setStatus(data)
        setResumed(data.running)

        if (data.running) {
          watching = true
        } else {
          // прогон завершён: ошибку чужого профиля не показываем,
          // периодический опрос больше не нужен
          if (watching && data.error) setError(`Бэкенд: ${data.error}`)
          return
        }
      } catch (err) {
        if (stopped || controller?.signal.aborted) return
        console.warn('get_posts_status при загрузке недоступен:', err)
        // сервер не ответил — не долбим его в цикле, возвращаемся нескоро
        clearTimer()
        timer = setTimeout(tick, POLL_TIMEOUT_MAX)
        return
      } finally {
        controller = null
      }

      clearTimer()
      timer = setTimeout(tick, POLL_INTERVAL)
    }

    stopWatchRef.current = {
      stop: () => {
        stopped = true
        clearTimer()
        controller?.abort()
        controller = null
        stopWatchRef.current = null
      },
      pause: () => {
        if (stopped) return
        clearTimer()
      },
      wake: () => {
        if (stopped) return
        clearTimer()
        void tick()
      },
    }

    void tick()

    return () => stopWatchRef.current?.stop()
  }, [])

  // вкладка свернута — браузер троттлит setTimeout; на возврате опрашиваем сразу
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return

      if (abortRef.current) {
        const id = query.trim()
        if (id)
          void fetchStatus(abortRef.current.signal, id).catch(() => undefined)
        return
      }

      stopWatchRef.current?.wake()
    }

    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [query])

  // одиночный прогресс показываем той же строкой, что и пакетный список
  const singleTask: IBatchTask | null =
    status && (loading || resumed)
      ? {
          index: 1,
          id: status.id,
          state: status.running
            ? 'running'
            : status.error
              ? 'error'
              : 'success',
          current: status.current,
          total: status.total,
          elapsedMs: status.elapsedMs,
          postsCount: status.current,
          error: status.error,
        }
      : null

  return (
    <div className={styles.container}>
      {/* Header */}
      <header className={styles.header}>
        <Link href='/' className={styles.logo}>
          <div className={styles.logo_icon}>W</div>
          <span className={styles.logo_text}>Web Parser</span>
        </Link>

        <nav className={styles.nav}>
          <Link href='/instagram' className={styles.nav_link}>
            Instagram
          </Link>
          <Link href='/top-instagram' className={styles.nav_link}>
            Reserv
          </Link>
        </nav>
      </header>

      {/* Main Content */}
      <main
        className={`${styles.main_content} ${tasks.length ? styles.main_content_top : ''}`}
      >
        <h1 className={styles.title}>Instagram short codes</h1>
        <p className={styles.subtitle}>
          Get the list of short codes for all posts and reels of a profile.
        </p>

        {/* Search Form */}
        <form className={styles.search_form} onSubmit={handleSubmit}>
          <input
            ref={fileInputRef}
            type='file'
            accept='.txt,text/plain'
            className={styles.hidden}
            onChange={handleFileChosen}
          />

          <button
            type='button'
            className={styles.download_button}
            onClick={handleDownloadFile}
            disabled={loading || downloading}
          >
            <svg
              className={styles.search_icon}
              viewBox='0 0 24 24'
              fill='none'
              stroke='currentColor'
              strokeWidth='2'
              strokeLinecap='round'
              strokeLinejoin='round'
            >
              <path d='M12 3v12' />
              <path d='m7 10 5 5 5-5' />
              <path d='M5 21h14' />
            </svg>
            {downloading ? 'Downloading...' : 'Download file'}
          </button>

          <div className={styles.search_field}>
            <input
              type='text'
              className={styles.search_input}
              placeholder='Search or paste the Instagram URL'
              value={query}
              onChange={e => setQuery(e.target.value)}
            />

            {query && (
              <button
                type='button'
                className={styles.clear_button}
                onClick={handleClear}
                aria-label='Сбросить'
              >
                <svg
                  className={styles.clear_icon}
                  viewBox='0 0 24 24'
                  fill='none'
                  stroke='currentColor'
                  strokeWidth='2'
                  strokeLinecap='round'
                >
                  <path d='M18 6 6 18' />
                  <path d='m6 6 12 12' />
                </svg>
              </button>
            )}
          </div>

          <button
            type='submit'
            className={styles.search_button}
            disabled={loading}
          >
            <svg
              className={styles.search_icon}
              viewBox='0 0 24 24'
              fill='none'
              stroke='currentColor'
              strokeWidth='2'
            >
              <circle cx='11' cy='11' r='8' />
              <path d='m21 21-4.35-4.35' />
            </svg>
            {loading ? 'Loading...' : 'Search'}
          </button>
        </form>

        {/* Пакетный прогресс по id из файла — сразу под формой */}
        {tasks.length > 0 && <BatchProgress tasks={tasks} />}

        {/* Одиночный индикатор — только когда нет пакетного списка */}
        {singleTask && tasks.length === 0 && (
          <BatchProgress tasks={[singleTask]} />
        )}

        {error && <p className={styles.error_text}>{error}</p>}
      </main>
    </div>
  )
}

export default function InstagramGelleryPage() {
  // useSearchParams суспензит при prerender, поэтому нужна Suspense-граница:
  // без неё next build падает на статическом роуте
  return (
    <Suspense fallback={null}>
      <InstagramGalleryView />
    </Suspense>
  )
}
