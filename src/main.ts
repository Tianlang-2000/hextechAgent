import { createApp } from 'vue'
import App from './App.vue'
import DesktopCards from './components/DesktopCards.vue'
import './style.css'
const surface = location.hash.slice(1)
if (surface === 'summon' || surface === 'deck' || surface === 'reward') {
  document.documentElement.classList.add('is-overlay')
  createApp(DesktopCards, { surface }).mount('#app')
} else createApp(App).mount('#app')
