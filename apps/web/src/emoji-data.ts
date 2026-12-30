export interface EmojiChoice {
  readonly emoji: string;
  /** The accessible name; search looks at it and at the keywords. */
  readonly name: string;
  readonly keywords: string;
}

export interface EmojiCategory {
  readonly name: string;
  readonly emoji: readonly EmojiChoice[];
}

/** One emoji per line: the emoji, its name, and after `|` more words to find it by. */
function category(name: string, lines: string): EmojiCategory {
  const emoji = lines
    .trim()
    .split('\n')
    .map((line) => {
      const [head = '', keywords = ''] = line.split('|');
      const space = head.indexOf(' ');
      return { emoji: head.slice(0, space), name: head.slice(space + 1), keywords };
    });
  return { name, emoji };
}

/**
 * A small own list, so that picking an icon needs no package and no request. Every entry is one
 * emoji that the API accepts.
 */
export const EMOJI_CATEGORIES: readonly EmojiCategory[] = [
  category(
    'Smileys',
    `
😀 grinning face|smile happy
😄 smiling eyes|happy joy laugh
😂 tears of joy|laugh funny
🙂 slight smile|ok fine
😉 wink|joke
😊 blush|warm happy
😍 heart eyes|love like
🤩 star struck|wow excited
😎 sunglasses|cool
🤓 nerd|geek glasses study
🤔 thinking|question hmm idea
😴 sleeping|rest night
🥳 partying|celebrate birthday
😅 sweat smile|relief
😭 crying|sad tears
😱 screaming|fear shock
🤯 exploding head|mind blown
🤖 robot|bot machine ai
👻 ghost|halloween
👽 alien|space
`,
  ),
  category(
    'People',
    `
👍 thumbs up|yes approve good
👎 thumbs down|no bad
👏 clapping hands|applause praise
🙌 raising hands|celebrate hooray
🤝 handshake|deal agreement partner
🙏 folded hands|please thanks
💪 flexed arm|strong gym
👀 eyes|look review watch
🧠 brain|mind think
👤 person silhouette|user profile
👥 people|team group users
🧑‍💻 technologist|developer code work
🧑‍🏫 teacher|lesson class
🧑‍🔬 scientist|research lab
🧑‍🎨 artist|design paint
🧑‍🍳 cook|chef kitchen
👶 baby|child
👋 waving hand|hello bye welcome
✍️ writing hand|write draft
`,
  ),
  category(
    'Nature',
    `
🌱 seedling|grow plant new
🌿 herb|leaf plant
🌳 tree|forest nature
🌵 cactus|desert
🌸 blossom|flower spring
🌻 sunflower|flower summer
🍀 clover|luck
🍁 maple leaf|autumn fall
🐶 dog|pet puppy
🐱 cat|pet kitten
🦊 fox|animal
🐼 panda|animal
🐝 bee|insect busy
🦋 butterfly|insect change
🐢 turtle|slow
🦉 owl|wise night
🐙 octopus|sea
☀️ sun|weather sunny
🌙 crescent moon|night dark
⭐ star|favorite
🌈 rainbow|color
🔥 fire|hot urgent
💧 droplet|water
❄️ snowflake|cold winter
🌍 globe|earth world travel
`,
  ),
  category(
    'Food',
    `
🍎 apple|fruit red
🍌 banana|fruit
🍓 strawberry|fruit berry
🍋 lemon|fruit sour
🥑 avocado|fruit
🥕 carrot|vegetable
🌶️ pepper|spicy chili
🍞 bread|loaf bake
🧀 cheese|dairy
🍕 pizza|meal
🍔 burger|meal
🍜 noodles|ramen soup
🍣 sushi|fish
🍰 cake|dessert sweet
🍪 cookie|snack sweet
☕ coffee|drink cafe break
🍵 tea|drink
🍷 wine|drink glass
`,
  ),
  category(
    'Activity',
    `
🎯 target|goal aim focus
🏆 trophy|win award
🥇 gold medal|first winner
⚽ football|soccer sport
🏀 basketball|sport
🎾 tennis|sport
🏃 running|run sport fast
🚴 cycling|bike sport
🧘 meditation|yoga calm
🎮 video game|play controller
🎲 die|game chance
🧩 puzzle piece|part solve
🎨 palette|art design color
🎬 clapper board|film video movie
🎤 microphone|sing talk podcast
🎧 headphones|music listen
🎸 guitar|music
🎉 party popper|celebrate launch
🎁 gift|present
`,
  ),
  category(
    'Travel',
    `
🚀 rocket|launch space fast
✈️ airplane|flight travel trip
🚗 car|drive road
🚲 bicycle|bike
🚆 train|rail commute
⛵ sailboat|boat sea
🚧 construction|work in progress wip
🗺️ map|plan route
🧭 compass|direction guide
🏠 house|home
🏢 office building|company work
🏫 school|education
🏥 hospital|health
🏦 bank|money finance
🏭 factory|industry production
🏔️ mountain|peak hike
🏖️ beach|holiday vacation
🌆 city|town evening
⛺ tent|camp
`,
  ),
  category(
    'Objects',
    `
📝 memo|note write edit
📄 document|page file
📑 bookmark tabs|pages sections
📚 books|library docs read
📖 open book|read manual guide
📓 notebook|journal diary
📌 pushpin|pin important
📎 paperclip|attachment
📁 folder|directory files
📅 calendar|date schedule
📊 bar chart|statistics report
📈 chart up|growth increase
💡 light bulb|idea tip
🔍 magnifying glass|search find
🔒 lock|secure private
🔑 key|access password
🔧 wrench|tool fix settings
🔨 hammer|tool build
⚙️ gear|settings config
🧪 test tube|experiment test
💻 laptop|computer code
📱 phone|mobile
🖥️ desktop computer|monitor
📷 camera|photo picture
🔔 bell|notification reminder
📣 megaphone|announcement marketing
📦 package|box release ship
💰 money bag|budget finance
💳 credit card|payment
🛒 shopping cart|buy store
🗑️ wastebasket|trash bin
⏰ alarm clock|time deadline
⏳ hourglass|waiting time
`,
  ),
  category(
    'Symbols',
    `
❤️ red heart|love like
💙 blue heart|love
💚 green heart|love
✅ check mark button|done yes complete
❌ cross mark|no wrong cancel
❗ exclamation|important warning
❓ question|help faq
⚠️ warning|caution alert
🚫 prohibited|forbidden stop
♻️ recycling|reuse
🔗 link|url chain
💬 speech balloon|comment chat talk
💭 thought balloon|idea think
✨ sparkles|new shine magic
⚡ high voltage|fast energy
🔴 red circle|status dot
🟢 green circle|status dot ok
🟡 yellow circle|status dot
🔵 blue circle|status dot
🆕 new button|fresh
ℹ️ information|info about
🏁 chequered flag|finish end done
🚩 triangular flag|milestone mark
`,
  ),
];

/** Every category with the entries that match all words of the query. Empty ones are left out. */
export function searchEmoji(query: string): readonly EmojiCategory[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return EMOJI_CATEGORIES.flatMap((group) => {
    const emoji = group.emoji.filter((choice) => {
      const text = `${choice.name} ${choice.keywords} ${group.name}`.toLowerCase();
      return choice.emoji === query.trim() || words.every((word) => text.includes(word));
    });
    return emoji.length === 0 ? [] : [{ name: group.name, emoji }];
  });
}
