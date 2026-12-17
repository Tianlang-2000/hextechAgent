<script setup lang="ts">
import { onMounted, onUnmounted, ref, watch } from 'vue'
import { ArrowRight, ChevronDown, ChevronUp, Hexagon, Sparkles } from '@lucide/vue'
import type { DesktopCard, DesktopState } from '../shared'

const props = defineProps<{ surface: 'summon' | 'deck' | 'reward' }>()
const state = ref<DesktopState>({ cards: [], projects: [], expanded: false, selecting: false, reward: '' })
const pending = ref(false)
const choosing = ref('')
const destination = ref('')
const error = ref('')
let unsubscribe: (() => void) | undefined
const routeLabels = { continue: '接续原会话', project: '项目内新会话', standalone: '独立任务', choose: '选择工作位置' }

async function action(name: string, payload?: unknown) {
  error.value = ''
  try { await window.hextech?.action(name, payload) }
  catch (failure) { error.value = (failure as Error).message.replace(/^Error invoking remote method '.+?': (Error: )?/, '') }
}

async function select(card: DesktopCard) {
  if (pending.value || state.value.selecting) return
  if (card.route === 'choose' && (choosing.value !== card.id || !destination.value)) {
    choosing.value = card.id
    destination.value = ''
    return
  }
  pending.value = true
  try {
    const target = choosing.value === card.id ? destination.value : ''
    await action('desktop-select', {
      id: card.id, projectId: target && target !== 'standalone' ? target : undefined, standalone: target === 'standalone',
    })
  } finally { pending.value = false }
}

watch(() => state.value.expanded, expanded => {
  if (!expanded) { choosing.value = ''; destination.value = ''; error.value = '' }
})
onMounted(async () => {
  if (!window.hextech) return
  unsubscribe = window.hextech.onDesktop(value => { state.value = value })
  state.value = await window.hextech.getDesktop()
})
onUnmounted(() => unsubscribe?.())
</script>

<template>
  <button v-if="props.surface === 'summon'" class="summon" data-testid="summon-bar"
    :aria-expanded="state.expanded" :disabled="state.selecting" title="左键展开或收起，右键隐藏横条"
    @click="action('desktop-toggle')" @contextmenu.prevent="action('desktop-hide')">
    <span class="summon-mark"><Hexagon :size="26" :stroke-width="1"/><Sparkles :size="12"/></span>
    <span>{{ state.expanded ? '收起海克斯卡牌' : '选择海克斯卡牌' }}</span>
    <small>{{ state.cards.length }} 张</small>
    <ChevronDown v-if="state.expanded" :size="16"/><ChevronUp v-else :size="16"/>
  </button>

  <div v-else-if="props.surface === 'deck'" class="desktop-deck" :aria-busy="pending || state.selecting"
    @keydown.esc="choosing ? choosing = '' : action('desktop-toggle')">
    <article v-for="(card, index) in state.cards" :key="card.id" class="desktop-card" :style="{ '--slot': index }">
      <template v-if="choosing === card.id">
        <h2>{{ card.title }}</h2>
        <label :for="'destination-' + card.id">工作位置</label>
        <select :id="'destination-' + card.id" v-model="destination" :disabled="pending">
          <option disabled value="">选择工作位置</option>
          <option v-for="project in state.projects" :value="project.id" :key="project.id">{{ project.name }}</option>
          <option value="standalone">独立工作目录</option>
        </select>
        <div class="destination-actions">
          <button class="back" :disabled="pending" @click="choosing = ''">返回</button>
          <button class="apply" :disabled="!destination || pending" @click="select(card)">选择 <ArrowRight :size="14"/></button>
        </div>
      </template>
      <button v-else class="desktop-pick" data-testid="desktop-card" :disabled="pending || state.selecting" @click="select(card)">
        <span class="card-context">{{ card.project }} {{ card.badge }}</span>
        <span class="seal"><Hexagon :size="54" :stroke-width=".8"/><Sparkles :size="22" :stroke-width="1.3"/></span>
        <h2 :title="card.title">{{ card.title }}</h2>
        <p v-if="card.reason" :title="card.reason">{{ card.reason }}</p>
        <span class="pick-label">{{ routeLabels[card.route] }} <ArrowRight :size="14"/></span>
      </button>
    </article>
    <p v-if="error" class="deck-error" role="alert">{{ error }}</p>
  </div>

  <div v-else-if="state.reward" :key="state.reward" class="desktop-reward" data-testid="desktop-reward" role="status">
    <span class="reward-mark"><Hexagon :size="46" :stroke-width=".9"/><Sparkles :size="19"/></span>
    <div><strong>强化已选定</strong><p>{{ state.reward }}</p></div>
  </div>
</template>

<style scoped>
.summon { display: flex; align-items: center; justify-content: center; gap: 12px; width: 100%; height: 52px; color: #fff0c9; font-weight: 650; font-size: 14px; letter-spacing: .08em; border: 1px solid #ba9257; border-radius: 9px; background: linear-gradient(100deg, #191d2c, #332b3e 49%, #191d2c); box-shadow: inset 0 0 22px #e9b66c24; }
.summon:hover { background: linear-gradient(100deg, #222638, #45334d 49%, #222638); border-color: #f2c787; }
.summon small { color: #e0c28f; font-size: 12px; margin-left: 5px; letter-spacing: 0; }
.summon-mark, .seal, .reward-mark { display: inline-grid; flex-shrink: 0; place-items: center; color: #fed58d; }
.summon-mark svg, .seal svg, .reward-mark svg { grid-area: 1 / 1; }
.desktop-deck { display: flex; align-items: stretch; justify-content: center; height: 100vh; gap: 12px; padding: 4px 4px 8px; position: relative; }
.desktop-card { width: 260px; min-width: 0; max-width: 100%; padding: 13px; display: flex; flex-direction: column; border: 1px solid #a48768; border-radius: 10px; color: #fbecd6; background: radial-gradient(ellipse at 50% 0, #4c3959, transparent 73%), #171c28; box-shadow: inset 0 -15px 30px #080b1a75; animation: deal 210ms ease-out both; animation-delay: calc(var(--slot) * 34ms); }
.desktop-card:hover, .desktop-card:focus-within { border-color: #f6cb89; background-color: #222639; }
.desktop-pick { color: inherit; width: 100%; min-height: 0; height: 100%; display: flex; flex-direction: column; align-items: center; text-align: center; gap: 7px; padding: 0; }
.desktop-pick:focus-visible { outline-offset: 5px; }
.card-context { display: block; width: 100%; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; color: #d5c2a6; font-size: 11px; }
.seal { margin-block: 0 2px; filter: drop-shadow(0 0 9px #efb56db0); }
.desktop-card h2 { font-size: clamp(13px, 2vw, 18px); line-height: 1.35; overflow-wrap: anywhere; min-height: 2.7em; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.desktop-card p { color: #e0d6e7; font-size: 12px; line-height: 1.45; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
.pick-label { margin-top: auto; width: 100%; display: flex; align-items: center; justify-content: center; gap: 6px; padding: 7px 3px 2px; color: #f3cd95; border-top: 1px solid #dcb0754d; font-size: clamp(10px, 1.5vw, 12px); }
.desktop-card label { color: #e0d6e7; font-size: 12px; margin: 12px 0 6px; }
.desktop-card select { width: 100%; color: #f7e5ce; background: #262536; border: 1px solid #a48768; border-radius: 5px; padding: 6px; }
.destination-actions { display: flex; gap: 6px; flex-wrap: wrap; margin-top: auto; }
.destination-actions button { font-size: 12px; padding: 5px; }
.destination-actions .apply { color: #ffe1aa; }
.deck-error { position: absolute; z-index: 1; left: 8px; right: 8px; bottom: 6px; padding: 8px 12px; color: #ffe5dc; background: #45282f; border-radius: 6px; text-align: center; font-size: 12px; }
.desktop-reward { position: absolute; right: 6px; bottom: 6px; display: flex; align-items: center; gap: 11px; width: calc(100% - 12px); min-height: 78px; padding: 12px; overflow: hidden; color: #fff1cf; border: 1px solid #e1af66; border-radius: 9px; background: linear-gradient(125deg, #3d3153, #1b2536 68%); animation: reward-arrive 1.22s cubic-bezier(.22,.75,.22,1) both; }
.desktop-reward::after { content: ''; pointer-events: none; position: absolute; height: 230%; width: 22%; top: -50%; left: -45%; background: linear-gradient(90deg, transparent, #ffd89a66, transparent); transform: rotate(30deg); animation: glint 700ms 110ms ease-out both; }
.reward-mark { filter: drop-shadow(0 0 6px #ffd68b); }
.desktop-reward div { min-width: 0; }
.desktop-reward p { margin-top: 4px; color: #e7dacd; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
@keyframes deal { from { opacity: 0; transform: translateY(7px) scale(.98); } to { opacity: 1; transform: none; } }
@keyframes reward-arrive { 0% { opacity: 0; transform: translate(-24px, -17px) scale(.86); } 20%, 78% { opacity: 1; transform: none; } 100% { opacity: 0; transform: translateY(8px); } }
@keyframes glint { to { left: 128%; } }
</style>
