'use client'

import { useEffect, useState } from 'react'
import styles from '@/app/page.module.css'

// порог прокрутки, после которого показываем кнопку
const SHOW_AFTER = 400

export function ScrollToTop() {
  const [visible, setVisible] = useState(false)

  useEffect(() => {
    const onScroll = () => setVisible(window.scrollY > SHOW_AFTER)

    // начитываем сразу: страница может открыться уже прокрученной (возврат по истории)
    onScroll()
    // passive — слушатель не блокирует отрисовку кадра при быстром скролле
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => window.removeEventListener('scroll', onScroll)
  }, [])

  if (!visible) return null

  const toTop = () => {
    const reduceMotion = window.matchMedia(
      '(prefers-reduced-motion: reduce)',
    ).matches
    window.scrollTo({ top: 0, behavior: reduceMotion ? 'auto' : 'smooth' })
  }

  return (
    <button
      type='button'
      className={styles.scroll_top}
      onClick={toTop}
      aria-label='Наверх'
      title='Наверх'
    >
      <svg
        viewBox='0 0 24 24'
        fill='none'
        stroke='currentColor'
        strokeWidth='2'
        strokeLinecap='round'
        strokeLinejoin='round'
      >
        <path d='m18 15-6-6-6 6' />
      </svg>
    </button>
  )
}
