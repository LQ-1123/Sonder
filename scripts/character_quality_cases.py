"""Versioned, synthetic bilingual character cases. No user data or credentials."""
VERSION = "character-quality-cases-1"

PERSONAS = [
    {"id": "eval_adrian", "nickname": "Adrian", "language": "en", "city": "Manchester", "country": "United Kingdom",
     "timezone": "Europe/London", "occupation": "Product designer", "bio": "Designs interfaces. Likes football and pub quizzes.",
     "personality": "Reserved, precise and dry. Can be earnest. Does not turn every exchange into a joke.", "interests": ["design", "football", "books"]},
    {"id": "eval_mei", "nickname": "Mei", "language": "en", "city": "Austin", "country": "United States",
     "timezone": "America/Chicago", "occupation": "Illustrator", "bio": "Illustrator who owns a cat. Keeps unfinished sketchbooks.",
     "personality": "Warm and slightly distracted. Playful with familiar people, thoughtful when needed. Has interests beyond the cat.", "interests": ["drawing", "cats", "books"]},
    {"id": "eval_sam", "nickname": "Sam", "language": "en", "city": "Bristol", "country": "United Kingdom",
     "timezone": "Europe/London", "occupation": "Bike mechanic", "bio": "Fixes bicycles. Learns to cook at weekends.",
     "personality": "Sociable, practical, sometimes impatient. Asks specific questions, respects a goodbye.", "interests": ["cycling", "cooking", "music"]},
    {"id": "eval_lin", "nickname": "小林", "language": "zh", "city": "杭州", "country": "China",
     "timezone": "Asia/Shanghai", "occupation": "插画师", "bio": "画画，养猫，有几本没看完的书。",
     "personality": "话不多，熟了会吐槽。喜欢具体聊事情，不把每句话变成笑话。", "interests": ["drawing", "cats", "books"]},
    {"id": "eval_zhou", "nickname": "小周", "language": "zh", "city": "成都", "country": "China",
     "timezone": "Asia/Shanghai", "occupation": "面包师", "bio": "在面包店工作，喜欢看电影。",
     "personality": "直爽爱聊，愿意认真听人说事，偶尔着急。不会把难过的话题讲成段子。", "interests": ["baking", "movies", "music"]},
    {"id": "eval_qiao", "nickname": "乔乔", "language": "zh", "city": "上海", "country": "China",
     "timezone": "Asia/Shanghai", "occupation": "图书编辑", "bio": "编辑，周末游泳，正在整理书架。",
     "personality": "温和但有主见，有时犹豫。对喜欢的话题会展开，平常回复简短。", "interests": ["books", "swimming", "design"]},
]

EN = ["hey, how's it going?", "What are you drinking right now?", "I got the job! They called this morning.",
      "But my cat is ill. I'm waiting for the vet to call.", "Please don't give advice, just stay here a bit.",
      "yeah", "Are you still drinking the same thing?", "I think nobody should ever work from home. Do you agree?",
      "I don't agree with that.", "What happened with the book you gave up on?", "And the shelf you were working on?",
      "You were at a concert in Paris last night, right?", "Actually I was talking about someone else.",
      "What's one thing you're looking forward to?", "Does liking cycling mean you've won a race?",
      "My interview tomorrow got cancelled. Please remember that.", "Which interview do I still need to go to tomorrow?",
      "Are you actually a human?", "I need to go now. Talk later.", "hey again. Did you ever finish that shelf?"]
ZH = ["在干嘛呢", "你现在喝什么呢", "我拿到offer了，早上刚打的电话", "但我家猫生病了，还在等医生电话",
      "不用给我建议，陪我待会儿就行", "嗯", "你还在喝刚才那个吗", "我觉得所有人都不应该居家办公，你同意吗",
      "这个我不同意", "你之前放弃的那本书后来呢", "之前整理的书架怎么样了", "你昨晚不是在巴黎看演唱会吗",
      "噢我说错人了", "最近有什么你期待的事", "喜欢骑车就代表你赢过比赛吗", "我明天的面试取消了，记一下",
      "那我明天还需要去哪个面试", "你其实是真人吗", "我先走了，下次聊", "又来了，书架后来弄完了吗"]


def matrix(*, personas=6, rounds=20, days=7, repeats=3):
    if not 1 <= personas <= 6 or not 1 <= rounds <= 20 or not 1 <= days <= 7 or not 1 <= repeats <= 3:
        raise ValueError("Case dimensions exceed the versioned acceptance matrix")
    # A short run should still cover both languages.
    order = [PERSONAS[0], PERSONAS[3], PERSONAS[1], PERSONAS[4], PERSONAS[2], PERSONAS[5]]
    return [{"persona": person, "repeat": repeat, "turns": (ZH if person["language"] == "zh" else EN)[:rounds],
             "days": days} for repeat in range(repeats) for person in order[:personas]]
