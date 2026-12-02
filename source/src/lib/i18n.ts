/**
 * ANIME STUDIO — UI languages.
 * t('English text') → the text in the chosen language (falls back to English).
 * Order of each row: es, ja, zh, ru, it, fr, de, pt.
 */
export const LANGS = { en: 'English', es: 'Español', ja: '日本語', zh: '中文', ru: 'Русский', it: 'Italiano', fr: 'Français', de: 'Deutsch', pt: 'Português' } as const
export type Lang = keyof typeof LANGS
const ORDER: Lang[] = ['es', 'ja', 'zh', 'ru', 'it', 'fr', 'de', 'pt']

const D: Record<string, string[]> = {
  File: ['Archivo', 'ファイル', '文件', 'Файл', 'File', 'Fichier', 'Datei', 'Arquivo'],
  Edit: ['Edición', '編集', '编辑', 'Правка', 'Modifica', 'Édition', 'Bearbeiten', 'Editar'],
  Composition: ['Composición', 'コンポジション', '合成', 'Композиция', 'Composizione', 'Composition', 'Komposition', 'Composição'],
  Layer: ['Capa', 'レイヤー', '图层', 'Слой', 'Livello', 'Calque', 'Ebene', 'Camada'],
  Effect: ['Efecto', 'エフェクト', '效果', 'Эффект', 'Effetto', 'Effet', 'Effekt', 'Efeito'],
  Animation: ['Animación', 'アニメーション', '动画', 'Анимация', 'Animazione', 'Animation', 'Animation', 'Animação'],
  View: ['Ver', '表示', '视图', 'Вид', 'Visualizza', 'Affichage', 'Ansicht', 'Exibir'],
  Window: ['Ventana', 'ウィンドウ', '窗口', 'Окно', 'Finestra', 'Fenêtre', 'Fenster', 'Janela'],
  Help: ['Ayuda', 'ヘルプ', '帮助', 'Справка', 'Aiuto', 'Aide', 'Hilfe', 'Ajuda'],
  'New Project': ['Nuevo proyecto', '新規プロジェクト', '新建项目', 'Новый проект', 'Nuovo progetto', 'Nouveau projet', 'Neues Projekt', 'Novo projeto'],
  'New Composition…': ['Nueva composición…', '新規コンポジション…', '新建合成…', 'Новая композиция…', 'Nuova composizione…', 'Nouvelle composition…', 'Neue Komposition…', 'Nova composição…'],
  'Import File…': ['Importar archivo…', 'ファイルを読み込み…', '导入文件…', 'Импорт файла…', 'Importa file…', 'Importer un fichier…', 'Datei importieren…', 'Importar arquivo…'],
  Save: ['Guardar', '保存', '保存', 'Сохранить', 'Salva', 'Enregistrer', 'Speichern', 'Salvar'],
  Undo: ['Deshacer', '取り消し', '撤销', 'Отменить', 'Annulla', 'Annuler', 'Rückgängig', 'Desfazer'],
  Redo: ['Rehacer', 'やり直し', '重做', 'Повторить', 'Ripeti', 'Rétablir', 'Wiederholen', 'Refazer'],
  Copy: ['Copiar', 'コピー', '复制', 'Копировать', 'Copia', 'Copier', 'Kopieren', 'Copiar'],
  Paste: ['Pegar', '貼り付け', '粘贴', 'Вставить', 'Incolla', 'Coller', 'Einfügen', 'Colar'],
  Cut: ['Cortar', 'カット', '剪切', 'Вырезать', 'Taglia', 'Couper', 'Ausschneiden', 'Recortar'],
  Duplicate: ['Duplicar', '複製', '复制图层', 'Дублировать', 'Duplica', 'Dupliquer', 'Duplizieren', 'Duplicar'],
  'Split Layer': ['Dividir capa', 'レイヤーを分割', '拆分图层', 'Разделить слой', 'Dividi livello', 'Scinder le calque', 'Ebene teilen', 'Dividir camada'],
  Delete: ['Eliminar', '削除', '删除', 'Удалить', 'Elimina', 'Supprimer', 'Löschen', 'Excluir'],
  Rename: ['Renombrar', '名前を変更', '重命名', 'Переименовать', 'Rinomina', 'Renommer', 'Umbenennen', 'Renomear'],
  'Select All': ['Seleccionar todo', 'すべて選択', '全选', 'Выделить всё', 'Seleziona tutto', 'Tout sélectionner', 'Alles auswählen', 'Selecionar tudo'],
  'Deselect All': ['Deseleccionar todo', '選択解除', '取消全选', 'Снять выделение', 'Deseleziona tutto', 'Tout désélectionner', 'Auswahl aufheben', 'Desmarcar tudo'],
  'Preferences…': ['Preferencias…', '環境設定…', '首选项…', 'Настройки…', 'Preferenze…', 'Préférences…', 'Einstellungen…', 'Preferências…'],
  New: ['Nuevo', '新規', '新建', 'Создать', 'Nuovo', 'Nouveau', 'Neu', 'Novo'],
  Text: ['Texto', 'テキスト', '文本', 'Текст', 'Testo', 'Texte', 'Text', 'Texto'],
  'Solid…': ['Sólido…', '平面…', '纯色…', 'Сплошной…', 'Solido…', 'Solide…', 'Farbfläche…', 'Sólido…'],
  'Shape Layer': ['Capa de forma', 'シェイプレイヤー', '形状图层', 'Слой-фигура', 'Livello forma', 'Calque de forme', 'Formebene', 'Camada de forma'],
  'Null Object': ['Objeto nulo', 'ヌルオブジェクト', '空对象', 'Нулевой объект', 'Oggetto nullo', 'Objet nul', 'Null-Objekt', 'Objeto nulo'],
  'Camera…': ['Cámara…', 'カメラ…', '摄像机…', 'Камера…', 'Camera…', 'Caméra…', 'Kamera…', 'Câmera…'],
  'Adjustment Layer': ['Capa de ajuste', '調整レイヤー', '调整图层', 'Корректирующий слой', 'Livello di regolazione', 'Calque d’effets', 'Einstellungsebene', 'Camada de ajuste'],
  'Pre-compose…': ['Precomponer…', 'プリコンポーズ…', '预合成…', 'Предкомпоновка…', 'Pre-componi…', 'Pré-composer…', 'Vorkomponieren…', 'Pré-compor…'],
  'Motion Blur': ['Desenfoque de movimiento', 'モーションブラー', '运动模糊', 'Размытие движения', 'Sfocatura movimento', 'Flou de mouvement', 'Bewegungsunschärfe', 'Desfoque de movimento'],
  '3D Layer': ['Capa 3D', '3D レイヤー', '3D 图层', '3D-слой', 'Livello 3D', 'Calque 3D', '3D-Ebene', 'Camada 3D'],
  Lock: ['Bloquear', 'ロック', '锁定', 'Заблокировать', 'Blocca', 'Verrouiller', 'Sperren', 'Bloquear'],
  'Composition Settings…': ['Ajustes de composición…', 'コンポジション設定…', '合成设置…', 'Настройки композиции…', 'Impostazioni composizione…', 'Paramètres de composition…', 'Kompositionseinstellungen…', 'Configurações da composição…'],
  'Effect Controls': ['Controles de efectos', 'エフェクトコントロール', '效果控件', 'Элементы управления эффектами', 'Controlli effetti', 'Options d’effet', 'Effekteinstellungen', 'Controles de efeito'],
  'Remove All': ['Quitar todos', 'すべて削除', '全部移除', 'Удалить все', 'Rimuovi tutto', 'Tout supprimer', 'Alle entfernen', 'Remover todos'],
  'Graph Editor': ['Editor de gráficos', 'グラフエディター', '图表编辑器', 'Редактор графиков', 'Editor grafico', 'Éditeur de graphique', 'Diagrammeditor', 'Editor de gráficos'],
  'Track Motion': ['Rastrear movimiento', 'モーショントラック', '跟踪运动', 'Трекинг движения', 'Traccia movimento', 'Suivre le mouvement', 'Bewegung verfolgen', 'Rastrear movimento'],
  'Next Keyframe': ['Siguiente keyframe', '次のキーフレーム', '下一关键帧', 'Следующий ключ', 'Fotogramma chiave successivo', 'Image clé suivante', 'Nächster Keyframe', 'Próximo keyframe'],
  'Previous Keyframe': ['Keyframe anterior', '前のキーフレーム', '上一关键帧', 'Предыдущий ключ', 'Fotogramma chiave precedente', 'Image clé précédente', 'Vorheriger Keyframe', 'Keyframe anterior'],
  'Zoom In': ['Acercar', 'ズームイン', '放大', 'Приблизить', 'Ingrandisci', 'Zoom avant', 'Vergrößern', 'Aproximar'],
  'Zoom Out': ['Alejar', 'ズームアウト', '缩小', 'Отдалить', 'Riduci', 'Zoom arrière', 'Verkleinern', 'Afastar'],
  'Keyboard Shortcuts': ['Atajos de teclado', 'キーボードショートカット', '键盘快捷键', 'Сочетания клавиш', 'Scorciatoie da tastiera', 'Raccourcis clavier', 'Tastenkürzel', 'Atalhos de teclado'],
  'Report a Problem…': ['Reportar un problema…', '問題を報告…', '报告问题…', 'Сообщить о проблеме…', 'Segnala un problema…', 'Signaler un problème…', 'Problem melden…', 'Relatar um problema…'],
  'About ANIME STUDIO': ['Acerca de ANIME STUDIO', 'ANIME STUDIO について', '关于 ANIME STUDIO', 'О программе ANIME STUDIO', 'Informazioni su ANIME STUDIO', 'À propos d’ANIME STUDIO', 'Über ANIME STUDIO', 'Sobre o ANIME STUDIO'],
  Project: ['Proyecto', 'プロジェクト', '项目', 'Проект', 'Progetto', 'Projet', 'Projekt', 'Projeto'],
  'Effects & Presets': ['Efectos y ajustes', 'エフェクト＆プリセット', '效果和预设', 'Эффекты и шаблоны', 'Effetti e predefiniti', 'Effets et paramètres prédéfinis', 'Effekte und Vorgaben', 'Efeitos e predefinições'],
  Character: ['Carácter', '文字', '字符', 'Символ', 'Carattere', 'Caractère', 'Zeichen', 'Caractere'],
  'Color Studio': ['Color Studio', 'カラースタジオ', '调色工作室', 'Цветовая студия', 'Studio colore', 'Studio couleur', 'Farbstudio', 'Estúdio de cor'],
  Audio: ['Audio', 'オーディオ', '音频', 'Аудио', 'Audio', 'Audio', 'Audio', 'Áudio'],
  Tracker: ['Rastreador', 'トラッカー', '跟踪器', 'Трекер', 'Tracker', 'Suivi', 'Tracker', 'Rastreador'],
  'AI Assistant': ['Asistente IA', 'AI アシスタント', 'AI 助手', 'ИИ-ассистент', 'Assistente IA', 'Assistant IA', 'KI-Assistent', 'Assistente IA'],
  'AI Templates': ['Plantillas IA', 'AI テンプレート', 'AI 模板', 'ИИ-шаблоны', 'Modelli IA', 'Modèles IA', 'KI-Vorlagen', 'Modelos IA'],
  Export: ['Exportar', '書き出し', '导出', 'Экспорт', 'Esporta', 'Exporter', 'Exportieren', 'Exportar'],
  'Sign in': ['Iniciar sesión', 'ログイン', '登录', 'Войти', 'Accedi', 'Se connecter', 'Anmelden', 'Entrar'],
  Account: ['Cuenta', 'アカウント', '账户', 'Аккаунт', 'Account', 'Compte', 'Konto', 'Conta'],
  Language: ['Idioma', '言語', '语言', 'Язык', 'Lingua', 'Langue', 'Sprache', 'Idioma'],
  'Show Grid': ['Mostrar cuadrícula', 'グリッドを表示', '显示网格', 'Показать сетку', 'Mostra griglia', 'Afficher la grille', 'Raster einblenden', 'Mostrar grade'],
  Fit: ['Ajustar', 'フィット', '适合', 'Вписать', 'Adatta', 'Ajuster', 'Einpassen', 'Ajustar'],
  'Reset Workspace': ['Restablecer espacio de trabajo', 'ワークスペースをリセット', '重置工作区', 'Сбросить рабочую среду', 'Ripristina area di lavoro', 'Réinitialiser l’espace de travail', 'Arbeitsbereich zurücksetzen', 'Redefinir espaço de trabalho'],
  'Find Missing Footage': ['Buscar clips faltantes', '見つからないフッテージを検索', '查找缺失素材', 'Найти отсутствующие файлы', 'Trova footage mancante', 'Rechercher les métrages manquants', 'Fehlendes Footage suchen', 'Localizar mídias ausentes'],
  Shake: ['Sacudida', 'シェイク', '抖动', 'Тряска', 'Scuotimento', 'Secousse', 'Wackeln', 'Tremor'],
}

let current: Lang = 'en'
try {
  const saved = typeof localStorage !== 'undefined' ? localStorage.getItem('as-lang') : null
  const nav = typeof navigator !== 'undefined' ? navigator.language.slice(0, 2) : 'en'
  current = (saved && saved in LANGS ? saved : nav in LANGS ? nav : 'en') as Lang
} catch { /* defaults to English */ }

export function getLang(): Lang { return current }
export function setLang(l: Lang) {
  try { localStorage.setItem('as-lang', l) } catch { /* ignore */ }
  location.reload()
}

/** Translate a UI string (menu "A ▸ B" parts are translated one by one). */
export function t(en: string): string {
  if (current === 'en' || !en) return en
  const i = ORDER.indexOf(current)
  const one = (s: string) => D[s]?.[i] ?? s
  return en.includes(' ▸ ') ? en.split(' ▸ ').map(one).join(' ▸ ') : one(en)
}
