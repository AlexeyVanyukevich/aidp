import { BrowserRouter, Link, NavLink, Route, Routes } from 'react-router'
import type { QueryClient } from '@tanstack/react-query'
import { SessionControl, useMe } from './auth/AuthGate'
import { QuestionsWaiting } from './board/QuestionsWaiting'
import { CardDrawer } from './card/CardDrawer'
import { useBoardStream } from './stream'
import { BoardSettings } from './routes/BoardSettings'
import { Board } from './routes/Board'
import { Ideas } from './routes/Ideas'
import { Mockup } from './routes/Mockup'
import { Mockups } from './routes/Mockups'
import { Projects } from './routes/Projects'
import { Report } from './routes/Report'
import { Runners } from './routes/Runners'
import { Settings } from './routes/Settings'

export function App({ client }: { client: QueryClient }) {
  useBoardStream(client)
  const hosted = useMe()?.mode === 'hosted'
  return (
    <BrowserRouter>
      <header className="top">
        <Link to="/" className="brand">
          AI Delivery Platform
        </Link>
        {hosted ? <NavLink to="/runners">Runners</NavLink> : null}
        <NavLink to="/settings">Settings</NavLink>
        <QuestionsWaiting />
        <SessionControl />
      </header>
      <Routes>
        <Route path="/" element={<Projects />} />
        {hosted ? <Route path="/runners" element={<Runners />} /> : null}
        <Route path="/settings" element={<BoardSettings />} />
        <Route path="/p/:key/settings" element={<Settings />} />
        <Route path="/p/:key/ideas" element={<Ideas />} />
        <Route path="/p/:key/mockups" element={<Mockups />} />
        <Route path="/p/:key/mockups/:number" element={<Mockup />} />
        <Route path="/p/:key/report" element={<Report />} />
        <Route path="/p/:key" element={<Board />}>
          <Route path=":taskId" element={<CardDrawer />} />
        </Route>
      </Routes>
    </BrowserRouter>
  )
}
