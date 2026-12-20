import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { installBurmaldaValidation } from './lib/language'
import './styles/design.css'
import './styles/core.css'

installBurmaldaValidation()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
