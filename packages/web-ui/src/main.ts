import { createApp } from 'vue'
import { createPinia } from 'pinia'
import App from './App.vue'
import './style.css'
import { initAppearance } from './utils/appearance.js'

initAppearance()

const app = createApp(App)
app.use(createPinia())
app.mount('#app')
