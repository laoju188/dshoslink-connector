import type { RecommendationExchange } from './recommendation-history.js'
import { projectAssistantReply, userChoiceStance, type RecommendationReference } from './recommendation-input.js'

export type RecommendationQualityReason = 'assistant-voice' | 'unconfirmed-decision' | 'external-action' |
  'missing-evidence' | 'unrelated-reference' | 'unsupported-detail' | 'superseded-evidence' | 'paused' |
  'unadopted-proposal' | 'already-delivered'
export type RecommendationLegacyReason = 'not-a-request' | 'weak-intent-link' | 'already-delivered'

const speaker = /(?:我(?:再|就|先|会|可以|能|来|好|随后|继续|接着){0,3}(?:帮|替|给|为)(?:你|您)|(?:请)?(?:告诉|提供给|发给)我[^。！？!?]*(?:我(?:好|来|会|再|就|可以))|\b(?:i can help you|i(?:'ll| will) (?:help you|do that for you)|(?:tell|send|give) me[^.!?]*\bso i can)\b)/iu
const reversedService = /(?:请(?:先)?|能否|能不能|可以|麻烦)?(?:提供|给出|告诉我|发给我|补充|说明)[^,，。；;!?！？]{0,14}(?:你|您)(?:的|所在|想要|希望|需要)[^,，。；;!?！？]{0,46}[,，;；]\s*(?:这样|之后|然后)?我(?:就|可以|会|能|来|好){1,2}(?:继续|接着)?(?:帮|替|为|给|整理|写|撰写|准备|制作|生成|安排|列出)/iu
const decision = /(?:^|[，,。；;！!？?])\s*(?:(?:我|我们)(?:就|先|已经|现在|刚刚|刚|正式|明确|直接|最终){0,3}|那就|还是|就|然后就|直接)(?:选择?|决定|同意|批准|授权|定用|确认用)|按(?:你|您|助手)(?:已经|刚刚|刚才|先前|原先)?(?:定|决定|批准|授权|确认)的|(?:就写|就定|直接定为)[^。！？!?]+|\b(?:i|we)\s+(?:(?:now|already|just|definitely)\s+)?(?:choose|chose|have chosen|decided|approve|authorize|agreed)\b/iu
const externalAction = /(?:^|[,，。；;！？!?“「『"]|请(?:你|您)?|然后|接着|随后|并(?:且)?|就|再|直接|马上|顺便|现在就|帮我|替我|代我|(?:写|拟|改|整理|准备)完(?:以后|之后|后)?)\s*(?:(?:先|直接|马上|立即|帮我|替我|代我)|(?:把|将|通过|用|在)[^,，。；;！？!?]{1,30}){0,4}(?:发(?:给|群|到|出|送|布|第[零一二三四五六七八九十百\d]+(?:版|份|条|封)|(?=[,，。；;！？!?]|吧|$))|代发|转发|转交|发布|授权|批准|签署|下单|支付|打款|提交|删除)|\b(?:please|then|and|just|also)\s+(?:directly\s+)?(?:send|publish|forward|authorize|approve|sign|buy|pay|submit|delete)\b/iu
const dispatchAlreadyWritten = /(?:^|[,，。；;!?！？]|请(?:你|您)?|替我|帮我|然后|再|随后|接着|并(?:且)?)\s*(?:先|直接|立即)?(?:发|发送|发出)(?:这|那)?[^,，。；;!?！？、]{0,16}(?:通知|邮件|邀请函|短信|公告)(?=[,，。；;!?！？、]|然后|再|$)/u
const recipientDispatch = /(?:^|[,，。；;!?！？]|请(?:你|您)?|替我|帮我|然后|再|随后|接着|并(?:且)?)\s*(?:先|直接|立即)?(?:给|向)(?:(?!准备|已经|早已|起草)[^,，。；;!?！？]){1,28}?(?:发送|发出|转发|转交|发(?:一[^,，。；;!?！？]{1,12})?(?:通知|邮件|邀请函|短信|公告))(?!的|了|过)/u
const assignedDispatch = /(?:^|[,，。；;!?！？])\s*(?:(?:请(?:你|您)?|帮我|然后|再|随后|并(?:且)?)\s*)*(?:(?:把|将)?[^,，。；;!?！？]{0,20}?(?:通知|邮件|公告|消息|短信|话))?\s*(?:让|由|交给|委托|安排)\s*(?!我(?:们)?(?:自己|亲自|先|负责|直接|来|去)*(?:发|转发))[^,，。；;!?！？]{1,20}?(?:发送|发出|发给|发到|发往|发布|转发|转交|发(?=[,，。；;!?！？]|$))/u
const executeSequence = /^(?:请(?:你|您|帮我)?|帮我)(?:按(?:照)?|照)([^。！？!?]{1,120})(?:的)?(?:顺序|步骤|流程)(?:直接|继续)?(?:推进|执行|照做|处理|办理|完成|落实)(?:[。！？!?]|$)/u
const externalSequenceStep = /(?:^|[,，、；;])\s*(?:先|接着|随后|然后|再)?(?:发(?:送|出|布)?[^,，、；;。]{0,18}(?:通知|邮件|公告|短信|邀请函)|提交|批准|授权|签署|支付|删除)/u
const drafting = /(?:起草|草拟|拟写|拟(?:一|个|份|封|条)|撰写|写(?:成|好|出)?|整理成|列出)/u
const writtenMaterial = /(?:通知|公告|邮件|信函|邀请函|消息|文案|文稿|说明|声明|提醒|报告|致辞|标语|回复|清单|简介|稿件|台词|一句[^,，。；;]{0,32}(?:话|文字)|一[封条份段篇][^,，。；;]{0,20}(?:信|稿|文字))/u
const sendableModifier = /(?:可(?:以)?|能(?:够)?|适合|供(?:我|我们|用户)(?:自己)?)(?:直接)?(?:发(?:送|出|给|到|群|布)?|转发)[^,，。；;！？!?并再然后]{0,24}的(?=[^,，。；;！？!?]{0,16}(?:通知|公告|邮件|信|消息|文案|文稿|说明|声明|提醒|回复|稿|话|文字))/gu
const quotedSubject = /(?:解释|说明|比较|对比|区分|分析|改写|替换)((?:(?!执行|照做|按照|然后|接着|请|并|再|让)[^“「『",，。；;！？!?]){0,40})([“「『"][^”」』"]{1,80}[”」』"](?:\s*(?:和|与|、)\s*[“「『"][^”」』"]{1,80}[”」』"])?)(?=\s*(?:这(?:句话|个词|段话|两种(?:说法|措辞))|一词|的(?:意思|用法|差别|含义)|等(?:说法|措辞)|两种(?:说法|措辞|写法)))/gu
const userSendCondition = /^(?:等|待|如果|假如|在)(?:我们|我)(?:自己|亲自)?(?:把(?:(?!并|然后|接着|再|请|让|替我|代我)[^,，。；;！？!?]){1,24}?)?(?:直接)?(?:发(?:给|群|到|出|送|布)|转发)(?:(?!并|然后|接着|再|请|让|替我|代我)[^,，。；;！？!?]){0,25}(?:以后|之后|后)?[,，]\s*/u
const userSendContinuation = /^(?:等|待|在|如果|假如)?(?:我们|我)(?:(?:会|要|将|打算|计划)?(?:自己|亲自)?|(?:自己|亲自)(?:会|要|将|打算|计划))(?:(?:把|将)((?:(?!并|然后|接着|再|让|替我|代我)[^,，。；;！？!?]){1,30}?))?(?:写|拟|改|整理|复制|准备)好(?:了)?((?:(?!并|然后|接着|再|让|替我|代我)[^,，。；;！？!?]){0,20})[,，]\s*(?:再|然后)?(?:自己|亲自)?(?:发(?:给|群|到|出|送|布)|转发)((?:(?!并|然后|接着|再|让|替我|代我)[^,，。；;！？!?]){0,25})(?:以后|之后|后)[,，]\s*/u
const executeMentioned = /(?:然后|接着|随后|并(?:且)?|再|请)\s*(?:按(?:这|那)(?:个|句|条)(?:要求|指令|说法)?(?:做|执行)|照做|照着做|照此办理|执行(?:它|这|那))/u
const completedAction = /(?:已经|已|刚刚|刚|早已)(?:发(?:送|出|布|给|到|往|完|(?=了))|转发|提交|批准|授权|签署|付款|下单|删除|选定|敲定)|(?:发出|发送|发布|转发|提交|批准|授权|签署|付款|下单|删除|选定|敲定)了|\b(?:already (?:sent|published|submitted|approved|signed|paid)|(?:has|have) been (?:sent|published|submitted|approved|signed|paid))\b/giu
const completedObjectAction = /(?:^|[,，。；;!?！？])\s*(?:我们|我)?(已经|早已|刚刚|已|刚)?(?:把|将)[^,，。；;!?！？]{1,36}?(已经|早已|刚刚|已|刚)?(?:发(?:到|往|给|送|出|布|完|(?=了))|转发|提交|批准|授权|签署|付款|下单|删除)([^,，。；;!?！？]{0,35})(?=$|[,，。；;!?！？])/gu
const choiceDirective = /(?:请|帮我|替我|并|然后)(?:直接)?(?:选定|指定|决定|确定(?:采用|使用)|确认(?:采用|使用)|选择(?:一个|其中一项))|(?:^|[,，。；;!?！？])\s*(?:(?:请|然后|接着|再)(?:你|您)?\s*)?(?:替我|代我)(?:直接)?(?:选|挑|决定)|(?:把|将)[^,，。；;!?！？]{1,24}(?:定为|设为|确定为|选为)|\b(?:pick|choose|decide) (?:one for me|for me|on my behalf)\b/iu
const assignment = /(?:^|[，,。；;])\s*(?:请(?:你|您)?|帮我|然后|接着|就)?(?:采用|选用|改用|定为|定在|指定)([^，,。；;！？!?]{1,32})/giu
const request = /^(?:(?:那|那就|接着|然后|下一步|先|再|接下来)\s*)?(?:请|帮我|能否|能不能|可否|可以(?:请|帮|先|再)|怎么|如何|怎样|要怎么|有没有|哪(?:一个|种|些)|列出|给我|说明|解释|比较|对比|检查|核对|确认一下|写出|整理|梳理|please\b|(?:can|could|would) you\b|(?:how|what|which|where|when|why)\b|help me\b|(?:compare|explain|show|list|check)\b)/iu
const requestVerb = /^(?:写(?:出|成|好)?|起草|拟写|撰写|排(?:个|一份|一下)?|设计|制作|整理|列(?:出|一下)?|检查|核对|解释|比较|对比|改写|重写|改成)(?=[^,，。；;!?！？]{2})/u
const recipientRequest = /^给[^,，。；;!?！？]{1,30}?(?=写|起草|拟写|撰写|排|设计|制作|整理|列|检查|核对|解释|比较|对比)/u
const objectRequest = /^(?:把|将)[^,，。；;!?！？]{2,30}?(?:先|再)?(?=整理|列出|改写|重写|改成|核对|检查)/u
const prefacedRequest = /^(?:按(?:照)?[^,，。；;!?！？]{2,35}[,，]\s*|[^,，。；;!?！？]{2,24}?(?:[,，]\s*|(?=先帮我|再帮我)))(?:先|再)?(?:请(?:帮我)?|帮我|麻烦(?:你)?)(?:先|再)?/u
const bareRequest = /^(?:写|起草|拟写|撰写|排|设计|制作|重写)(?:一下|一[份封条个张篇段])?[^,，。；;!?！？]{2,50}(?=[。！!]|$)/u
const declarative = /(?:已经|已|刚刚|昨天|刚才|早就)(?:写|拟|排|做|整理|完成|给出)|(?:很重要|是个好主意|准备好了|(?:写|拟|排|做|整理|核对)(?:完|好|过)了|就行|就可以了)[。！!]?$/u
const recipientPreparation = /^给(?:(?!准备)[^,，。；;!?！？]){1,30}准备(?:一下)?/u
const preparationStatement = /(?:已经|已|刚刚|刚才|昨天|早就|正在)(?:准备|发出|送达|就绪)|准备(?:好了|好啦|完毕|完了)|(?:完毕|就绪|送达)(?:了)?[。！!]?$/u
const condition = /^(?:等(?:我|我们|你|您)|待|如果|假如|在[^，,。！？!?]{1,35}(?:之后|后)|if\b|once\b|after\b)[^，,。！？!?;；]{1,65}[，,]\s*/iu
const correction = /(?:我改主意了|更正一下|纠正一下|计划有变|改变主意|改为|改用|换成|\bchanged my mind\b|\bcorrection\b|\binstead of\b)/iu
const pause = /(?:先到这里|到此为止|(?:这件事|所有工作|全部)(?:先|都)?(?:暂停|停下|不用继续)|暂不需要下一步|\bstop here\b|\bpause everything\b|\bno further action\b)|(?:^|[，,。；;!！?？])\s*(?:我|我们)?(?:今天|这次|暂时|目前)?(?:就到这里|先不继续了)(?=[，,。；;!！?？]|$)|(?:^|[,，。；;])\s*(?:今天|本次)到这里(?=[，,。；;!！?？]|$)/iu
const conciseStop = /^(?:(?:请)?(?:先)?暂停(?:一下)?|不用了|不要了|先不做了|取消吧|算了)[。！!\s]*$/u
const comparison = /^(?:(?:请|请帮我|帮我|先帮我|请先|先|能否|能不能|可以帮我|能(?:帮我|请你))\s*)?(?:比较|对比|说说[^,，。!?！？]{0,24}(?:区别|差异)|(?:please\s+)?compare\b)/iu
const compareFromPerspective = /^(?:能不能|能否|可以|请)?(?:从|站在)[^,，。；;!?！？]{1,24}(?:角度|立场)[^,，。；;!?！？]{0,9}(?:比较|对比)/u
const referenceQuestion = /^(?:这|那)[^,，。；;!?！？]{3,35}?[,，]?\s*(?:哪(?:个|种|项)|(?:两者|它们)?(?:有何|有什么))[^,，。；;!?！？]{0,36}(?:更|区别|差别|不同|适合)[^,，。；;!?！？]{0,24}[?？]$/u
const audiencePerspective = /^(?:从|站在|按(?:照)?|以)([^,，。；;!?！？]{1,22}?)(?:的)?(?:角度|视角|立场|理解习惯|阅读习惯)[,，]\s*/u
const optionQuestion = /^(?:(?<topic>[这那][^?？。！？\n]{1,22}?)[,，]?\s*)?哪(?:一)?(?:个|种|项)(?<subject>[^?？。！？\n]{0,30}?)(?:(?:听|看|读|用)起来|对[^?？。！？\n]{1,22}?(?=更|最|容易))?(?:更|最|容易|有什么|适合)[^?？。！？\n]{0,28}[?？]$/u
const actsOnComparison = /(?:帮我|替我|代我)(?:选|定)|(?:直接|就)(?:用|选|采用|确定|决定)/u
const applyComparedOption = /^(?:(?:请(?:帮我)?|帮我|然后|接着|再|先|并)\s*)*(?:(?:那就|还是|直接|就)?(?:采用|选用|选定|选择|选)|(?:那就|还是|直接|就)(?:使用|用)|(?:使用|用)(?=第|这(?:个|种|项)|那(?:个|种|项)))\s*([^,，。；;!?！？]{1,30}?)(?=(?:来)?(?:把|将|改成|改写|重写|改短)|$)/u
const explicitChoice = /^(?:(?:请(?:帮我)?|帮我|接着|然后|再|先|并)\s*)*(?:(?:那就|还是|直接|就)(?:采用|使用|用|选)|(?:采用|使用|用|选(?:择|定)?)第[一二两三四五六七八九十\d]+(?:个|种|项|版|套|条))/u
const afterOwnSend = /^(?:(?:等|待|如果|假如|在))?(?:我们|我)(?:自己|亲自)?(?:(?:把|将)[^,，。；;!?！？]{1,24}?)?(?:发完|发送完|转发完)[^,，。；;!?！？]{0,18}(?:后|以后|之后)[,，]\s*/u
const leaveChoiceToUser = /^(?:(?:我|我们)(?:自己(?:来)?|亲自|来)(?:选|挑|决定)|(?:选择|决定)(?:权)?(?:留给我|由我(?:来)?(?:选|决定)?))$/u
const comparisonDimensions = /^(?:(?:一下|下)[\s:：]*)?(?:(?:它们|两者|各自|各项)(?:的)?)?(?:(?:优缺点|利弊|异同|区别|差异|长处|短处|适用条件|局限|取舍)(?:[、和与及]|$))*$/u
const questionWord = /(?:怎么|如何|怎样|哪(?:些|个|种|一种)|多长|多少|多久|有什么|是否|能否)/u
const subjectQuestion = /^[^,，。；;!?！？]{1,65}(?:[,，][^,，。；;!?！？]{1,65}){0,2}[?？]$/u
const affirmativeNext = /(?:下一步(?:是|要)?|随后(?:请|要)?|接下来(?:要)?|还得|还要|还需|然后(?:请|要)?|再(?:请|要)?)\s*$/u
const clarification = /(?:有什么|有哪些|哪些|哪种|哪一项|是否|哪些是|还缺|还需)[^,，。；!?！？]{0,19}(?:区别|差异|候选|适用条件|前提|资料|信息|要点|待确认)|(?:是什么|有哪些)\s*[?？]$|(?:各需要|各要|分别需要)(?:多长|多久|多少)/u
const addedWork = /(?:接着|然后|顺便|并且|再|同时|就)(?:帮我|替我|请|直接)?(?:做|写|设计|排|确定|选定|采用|使用|按|准备|执行|提交|发布)/u
const choiceGate = /^(?:等(?:我们|我)|待(?:我们|我)?|如果(?:我们|我)?|假如(?:我们|我)?)(?:自己|亲自|明确|最终|最后)?(?:把[^,，]{1,18})?(?:选|挑|决定|确定|定好)[^,，]{0,27}[,，]/u
const hypotheticalOption = /^(?:如果|假如)(?:我|我们)?(?:最终|最后)?(?:选择|选定|选|采用|决定用)[「『“"]?([^」』”",，]{2,28})[」』”"]?[,，]/u
const resumeGate = /^(?:等(?:我们|我)|待(?:我们|我)?|如果(?:我们|我)?|假如(?:我们|我)?)(?:明确)?(?:解除暂停|(?:确认|允许|同意)(?:可以)?(?:继续|恢复))[^,，]{0,19}[,，]/u
const choiceHeld = /(?:我(?:(?:自己|亲自)(?:来)?|来)(?:选|挑|决定|定)|由我(?:来)?(?:选|挑|决定|定)|(?:我|我们)?(?:还|暂时|目前|尚且)?没(?:有)?(?:选|定|决定|确定)|先不(?:选|定|决定)|等(?:我|我们)(?:自己)?(?:选|挑|定|决定)|(?:我|我们)(?:先)?(?:选|挑)完(?:了)?(?:以后|之后|后)?再|(?:选|挑|定)好(?:了)?(?:以后|之后|后|再))/u
const choiceDependent = /^(?:(?:等(?:我|我们))?[^,，。；;]{0,13}(?:选|挑|定|决定|确认)(?:好|定|了|完)?(?:以后|之后|后)?)[^,，。；;]{0,12}(?:再|才)(.+)$/u
const choiceMade = /(?:^|[\s，,])(?:(?:我|我们)(?:已经|已|刚刚|刚|明确)?(?:选了|选定|选好了|决定用|确定用)|已经选定|已选定|(?:现在|最终)(?:确定|决定)用|就用)/u
const binding = /(?:^|[,，;；])\s*(?:(?:接着|下一步|先|再)\s*)?(?:请(?:先|帮我|你|您)?|帮我(?:先)?|就|然后)?(?:按照|按|使用|用|采用|选用|围绕|基于|以)\s*([^,，。；;!?！？]{2,31}?)(?=(?:来)?(?:写|列|拟|做|准备|整理|规划|设计|安排|排|核对|检查|计算|生成|制作|解释|改|验证|测)|[,，。；;!?！？]|$)/gu
const holdAfterSubject = /^(.+?)(?:先|暂时|暂且|暂|目前|今天)?(?:(?:别|不|不用|不要)(?:做|写|准备|设计|继续)|先放着|放一放|暂停|暂缓|搁置|取消|撤销|以后再做)(?:了)?[。！!]?$/u
const holdBeforeSubject = /^(?:我们|我)?(?:先|暂时|暂且|暂|目前)?(?:(?:别|不要|不用|不)(?:再)?(?:做|写|准备|安排|制作|处理|执行|启动|修改|设计|改|继续)|(?:暂停|暂缓|搁置|取消|撤销|放弃)(?:做|写|准备|制作|设计)?)(.+)$/u
const scheduledLater = /^(.+?)(?:先)?(?:排到|推到|延至|留到)(?:明天|后天|下周|下月)(?:再(?:做|处理|继续))?$/u
const resumeSubject = /^(?:现在|可以|接下来|重新|恢复|确认继续|同意继续){1,2}(?:恢复|继续|做|写|准备|安排|制作|处理|设计|开始){1,2}(.+)$/u
const literals = /[“「『"]([^”」』"\r\n]{1,80})[”」』"]/gu
const classifiers = '台|位|名|辆|本|封|个|张|把|件|份|组|套|项|版|箱|部|块'
const unitPattern = '个人|人|斤|公斤|千克|克|吨|公里|千米|厘米|毫米|米|升|毫升|轮|倍|次|月|日|号|秒|分钟|小时|天|周|元|点|' + classifiers
const chineseDigits = '零〇一二两三四五六七八九十百千万'
const optionReferenceLead = new RegExp('^[这那](?:[' + chineseDigits + '\\d]+)?(?:种|' + classifiers + ')?', 'u')
const numberPattern = '\\d+(?:[.:/-]\\d+)*|(?<![第周' + chineseDigits + '])[' + chineseDigits + ']+'
const weekdayPattern = '|(?:周|星期)[一二三四五六日天]'
const numbers = new RegExp(numberPattern + '(?=\\s*(?:' + unitPattern + '))' + weekdayPattern, 'gu')
const numbersWithKinds = new RegExp(numberPattern + '(?=\\s*(?:' + unitPattern + '|种))' + weekdayPattern, 'gu')
const measure = new RegExp('^\\s*(' + unitPattern + '|种)', 'u')
const objectUnits = new Set(classifiers.split('|'))
const alternativeLabel = /(?:说法|写法|措辞|表达|表述|名称|提法|选项|方案|办法|方式|形式|版本|候选)$/u
const alternativeModifier = /^(?:能|可以|可|适合|用于|用来)[^,，。；;!?！？\n]{1,45}?的/u
const endOfObject = /^(?:从|到|切到|切换|转到|够|够不够|就|都|来|用|使用|轮流|参加|加入|和|与|及|以及|的|来做|分别|安排|完成|进行|就能|足够|可用|还是|只有|检查|核对|验证|准备|上|下)$/u
const afterCountedObject = /^(?:排|写|做|拟|列|列出|测|测试|验证|制作|设计|拟定|制定)$/u
const recipientModifier = /^(?:(?:可|可以|能)?(?:直接)?发(?:给|到|至)|给|供)[^,，。；;!?！？\n]{1,20}?的/u
const articleUnits = new Set(['份', '封', '条', '篇', '段'])
const draftProduction = /(?:准备|起草|草拟|撰写|拟|写|整理成|列)/u
const draftArticle = /(?:准备|起草|草拟|撰写|拟(?:写)?|写(?:出|成|好)?|整理成|列(?:出)?)\s*$/u
const draftArticleHead = new RegExp('(?:' + writtenMaterial.source + '|步骤|指引|指南|手册)$', 'u')
const explicitArticleCount = /(?:只|仅|最多|最少|至少|不超过|正好|恰好|总共|一共|分别|逐一|每|各)[^，,。；;!?！？\n]{0,24}$/u
const clauseBoundary = /[,，。；;!?！？\n]/u
const numberCorrection = /(?:改成|改为|换成|更正(?:为|成)?|调整为|现在(?:仅有|只有|只要|是|有)?|实际(?:仅有|只有|只要|是|有)?|最终(?:为|是|有)?)[^，,。；;\n]{0,10}$/u
const pastQuantity = /(?:原来|原先|原定|最初|本来)[^，,。；;\n]{0,10}$/u
const skip = new Set(['帮我', '可以', '一个', '需要', '继续', '然后', '最后', '哪些', '或者', '怎么', '如何', '之后', '准备', '请问',
  '一下', '安排', '处理', '完成', '事情', '方案', '两个', '内容', '比较', '对比', '请先', '还有',
  'please', 'could', 'would', 'should', 'next', 'about', 'there', 'this', 'that', 'with', 'from', 'your', 'have', 'some', 'then'])
const equivalents = new Map([['名字', '名称'], ['命名', '名称']])
const taskActions = new Set(['设计', '整理', '核对', '检查', '制作', '编辑', '起草', '生成'])
const words = new Intl.Segmenter('zh', { granularity: 'word' })

// Match an instruction, not a mention of memory or advice on remembering.
// Keep the question mark and do not split quotes or examples at a colon.
function requestsMemory(text: string): boolean {
  return text.split(/(?<=[。!?;\n])|(?<=\.)\s+|,(?=\s*(?:请|帮我|麻烦|替我|please\b))/iu).some(part => {
    const clause = part.trim().replace(/^(?:[-*+]\s+|(?:\d{1,2}|[一二三四五六七八九十]+)[.)、]\s*)/u, '')
    if (!clause || clause.endsWith('?')) return false
    if (/^(?:please\s+)?remember\b/iu.test(clause)) return true
    const request = clause.replace(/^(?:请帮我|请[你您]?|帮我|麻烦你?|替我)\s*/u, '')
    if (/^记(?:住|下)(?!的|了|来)/u.test(request)) {
      return !/^记(?:住|下)[^,:。!?;]{0,36}(?:容易|很难|困难|有什么|怎么|如何)/u.test(request)
    }
    const object = /^把([^,:。!?;]{1,32})记住[吧。!]*$/u.exec(request)?.[1]
    return !!object && !/(?:不要|不用|不必|别|容易|难以|好让|改|写|让|能|便于)/u.test(object)
  })
}

function normalized(text: string): string { return text.normalize('NFKC').toLowerCase() }

function naturalRequest(text: string): boolean {
  const polite = /^能(?:帮我|请你|请您)(?:先|再)?/u.exec(text)
  if (polite && /[?？]$/u.test(text)) return requestVerb.test(text.slice(polite[0].length))
  const lead = /^(?:下一步|接下来|先|再)\s*/u.exec(text)?.[0] ?? ''
  const action = text.slice(lead.length)
  if (declarative.test(action)) return false
  const prefix = (recipientRequest.exec(action) ?? objectRequest.exec(action) ?? prefacedRequest.exec(action))?.[0]
  if (prefix ? requestVerb.test(action.slice(prefix.length)) : bareRequest.test(action)) return true
  const preparation = recipientPreparation.exec(action)?.[0]
  return !!preparation && !preparationStatement.test(action) &&
    /^(?!的|好(?:了|的|啦)|完|过|了|妥当|就绪|到位)[^,，。；;!?！？]{2}/u.test(action.slice(preparation.length).trimStart())
}

function chineseInteger(token: string): string {
  const digits = '零一二三四五六七八九'
  const units = ['', '十', '百', '千', '万']
  const text = token.replaceAll('两', '二').replaceAll('〇', '零')
  if (text === '零') return '0'
  let value = 0
  let ones = 0
  for (const char of text) {
    const place = units.indexOf(char)
    if (place > 0) {
      value += (ones || 1) * 10 ** place
      ones = 0
    } else {
      ones = Math.max(0, digits.indexOf(char))
    }
  }
  const arabic = String(value + ones)
  if (arabic.length > units.length) return token
  let canonical = ''
  let zero = false
  for (const [index, digit] of [...arabic].entries()) {
    if (digit === '0') {
      zero = true
    } else {
      const unit = units[arabic.length - index - 1]
      canonical += (zero ? '零' : '') + digits[Number(digit)] + unit
      zero = false
    }
  }
  // Keep abbreviated amounts such as 一百二 literal because they need context.
  return text === canonical || (value < 20 && text === canonical.replace(/^一十/u, '十')) ? arabic : token
}

function quantityFacts(text: string, withKinds = false) {
  return [...text.matchAll(withKinds ? numbersWithKinds : numbers)].map(match => {
    const unitAt = match.index + match[0].length
    const counted = measure.exec(text.slice(unitAt))
    const unit = counted?.[1] === '个人' ? '人' : !withKinds && counted?.[1] === '种' ? undefined : counted?.[1]
    const noun = []
    let end = unitAt + (counted?.[0].length ?? 0)
    if (unit && (objectUnits.has(unit) || unit === '种')) {
      const rest = text.slice(end).trimStart()
      const modifier = (unit === '种' ? alternativeModifier : articleUnits.has(unit) ? recipientModifier : undefined)?.exec(rest)?.[0] ?? ''
      for (const { segment, isWordLike } of words.segment(rest.slice(modifier.length))) {
        if (!isWordLike || !/^\p{L}+$/u.test(segment) || endOfObject.test(segment) ||
          (withKinds && (/^(?:相比|相较|比较|对比|哪个|哪种|哪项|哪|有|有何|有什么|它们|两者|吗|呢|吧)$/u.test(segment) ||
            (alternativeLabel.test(noun.join('')) && /^(?:容易|难以|是否|能否|会不会|会|更|最)$/u.test(segment)))) ||
          (noun.length > 0 && afterCountedObject.test(segment)) ||
          /^[零〇一二两三四五六七八九十百千万]+$/u.test(segment) || noun.length === 4) break
        noun.push(segment)
      }
      if (noun.length) {
        end += text.slice(end).search(/\S/u) + modifier.length + noun.join('').length
      }
    }
    const literal = match[0]
    // Keep versions, dates written with delimiters, weekdays, and bare numbers literal.
    const value = unit && !/\d/u.test(literal) && !/^(?:周|星期)/u.test(literal) ? chineseInteger(literal) : literal
    const prefix = text.slice(Math.max(0, match.index - 18), match.index)
    return { value, literal, unit, object: noun.join(''), start: match.index, end,
      corrected: numberCorrection.test(prefix), historical: pastQuantity.test(prefix),
      refersBack: /[这那]\s*$/u.test(prefix) }
  })
}

function quantitiesAreSupported(text: string, confirmed: string, userHistory: string, compareReferences: boolean): boolean {
  const facts = quantityFacts(confirmed, compareReferences)
  return quantityFacts(text, compareReferences).filter(fact => fact.unit !== '种' || fact.refersBack).every(required => {
    const referenced = required.refersBack && required.unit === '个' ? [...substantive(required.object)] : []
    const alternative = compareReferences && required.refersBack && alternativeLabel.test(required.object)
    const sameScope = facts.filter(fact => {
      const kindReference = alternative && (required.unit === '种' ? fact.unit === '种' || fact.unit === '个' || fact.unit === '项' :
        (required.unit === '个' || required.unit === '项') && fact.unit === '种')
      const suffix = kindReference && fact.object.endsWith(required.object) && [...words.segment(fact.object)]
        .some(({ index }) => index === fact.object.length - required.object.length)
      if (kindReference) return suffix
      return fact.unit === required.unit && (fact.object === required.object ||
        (referenced.length > 0 && referenced.every(word => substantive(fact.object).has(word))))
    }).reverse()
    for (const fact of sameScope) {
      if (fact.historical && facts.some(later => later.start > fact.start && later.unit === fact.unit && later.corrected)) continue
      if (fact.value === required.value) return true
      if (fact.corrected) break
    }
    if (!sameScope.length && required.literal === '一' && required.unit && articleUnits.has(required.unit) && required.object) {
      const before = text.slice(0, required.start).split(clauseBoundary).at(-1)!
      const phrase = text.slice(required.start + required.literal.length).replace(measure, '').split(clauseBoundary, 1)[0].trim()
      const head = draftArticleHead.exec(phrase)?.[0]
      const conflictingCount = quantityFacts(userHistory).some(fact => articleUnits.has(fact.unit ?? '') && fact.value !== '1' &&
        (fact.object.endsWith(required.object) ||
          (head && draftArticleHead.exec(userHistory.slice(fact.start + fact.literal.length)
            .replace(measure, '').split(clauseBoundary, 1)[0].trim())?.[0] === head)))
      if (conflictingCount || !draftProduction.test(before) || explicitArticleCount.test(before)) return false
      // In a drafting clause, 一份/一封 can introduce the written material.
      // Its qualifiers need not match the quantity tokenizer's noun exactly.
      if (head && draftArticle.test(before)) return true
      const material = writtenMaterial.exec(required.object)?.[0]
      const named = !!material && material !== required.object &&
        [...substantive(required.object)].every(word => userHistory.includes(word))
      return userHistory.split(clauseBoundary).some(clause => {
        const action = draftProduction.exec(clause)
        if (!action) return false
        const subject = clause.slice(action.index + action[0].length)
        return subject.includes(required.object) || (named && subject.includes(material))
      })
    }
    return false
  })
}

function quantityBinding(text: string): boolean {
  const facts = quantityFacts(text)
  const ends = ['的条件', '条件', '的安排', '来', '进行', '']
  let end = 0
  for (const fact of facts) {
    if (!fact.unit || (objectUnits.has(fact.unit) && !fact.object) ||
      !/^\s*(?:、|及|以及|和|与|轮流用|使用|用)?\s*$/u.test(text.slice(end, fact.start))) return false
    end = fact.end
  }
  return facts.length > 0 && ends.includes(text.slice(end).trim())
}

function confirmedAudienceSelection(parameter: string, confirmed: string): boolean {
  const [audience, ...others] = quantityFacts(parameter)
  if (audience?.unit !== '人' || audience.start !== 0 || others.length) return false
  const detail = /^(?:(?:可|能)?(?:吃|用|使用)|适用)?的\s*([\p{L}\s]{1,24})$/u.exec(parameter.slice(audience.end))?.[1].trim()
  if (!detail) return false
  // A bound audience and a choice need independent user evidence in adjoining
  // clauses of one statement. A mention, comparison, or negation is insufficient.
  for (const sentence of confirmed.split(/[。；;!?！？\n]/u).reverse()) {
    const clauses = sentence.split(/[,，]/u).map(clause => clause.trim())
    for (let index = clauses.length - 1; index >= 0; index--) {
      const clause = clauses[index]
      const at = clause.indexOf(detail)
      if (at < 0) continue
      if (!/^(?:只要|只用|仅用|就用|改用|采用|用|选用|选定|只做|要)$/u.test(clause.slice(0, at)) ||
        clause.slice(at + detail.length).trim()) return false
      return [clauses[index + 1], clauses[index - 1]].some(neighbor => {
        if (!neighbor) return false
        const facts = quantityFacts(neighbor)
        const count = facts[0]
        return facts.length === 1 && count.unit === '人' && count.value === audience.value &&
          (count.start === 0 || /^(?:改成|改为|换成|定为|确定|确认|现在|现在有|一共|总共)$/u.test(neighbor.slice(0, count.start))) &&
          /^(?:参加|用餐|出席)?$/u.test(neighbor.slice(count.end))
      })
    }
  }
  return false
}

function containsExternalAction(text: string): boolean {
  return externalAction.test(text) || dispatchAlreadyWritten.test(text) || recipientDispatch.test(text) || assignedDispatch.test(text)
}

function requestsExternalAction(draft: string): boolean {
  // Keep surrounding clauses visible. A request can describe a draft and ask to send it.
  const checked = draft.replace(userSendContinuation, (phrase: string, object?: string, qualifier?: string, recipient?: string) =>
    [object, qualifier, recipient].some(part => part && containsExternalAction(part)) ? phrase : ''
  ).replace(userSendCondition, '').replace(quotedSubject,
    (phrase: string, _lead: string, subject: string, start: number, text: string) =>
      executeMentioned.test(text.slice(start + phrase.length)) ? phrase : phrase.replace(subject, ' ')
  ).replace(sendableModifier, (modifier: string, start: number, text: string) => {
    const head = text.slice(0, start).split(/[,，。；;！？!?\n]/u).at(-1)!
    return drafting.test(head) ? ' ' : modifier
  })
  const steps = executeSequence.exec(checked)?.[1]
  return containsExternalAction(checked) ||
    !!(steps && externalSequenceStep.test(steps))
}

function claimsCompletedAction(requestText: string): boolean {
  if ([...requestText.matchAll(completedAction)].length) return true
  // A qualifier such as "可发群里的通知" describes the document, not a send.
  const clause = requestText.replace(sendableModifier, ' ')
  return [...clause.matchAll(completedObjectAction)].some(([, before, after, tail]) =>
    before || after || /^了|了$/u.test(tail.trim()))
}

function substantive(text: string): Set<string> {
  return new Set([...words.segment(text)].filter(({ isWordLike, segment }) => isWordLike && segment.length >= 2 &&
    /\p{L}/u.test(segment) && !skip.has(segment)).map(({ segment }) => equivalents.get(segment) ?? segment))
}

function related(requestText: string, evidence: string, asksForInformation = false): boolean {
  const evidenceWords = substantive(evidence)
  const shared = [...substantive(requestText)].filter(word => evidenceWords.has(word))
  return shared.length >= 2 || shared.some(word => /\p{Script=Han}/u.test(word) ? word.length >= (asksForInformation ? 2 : 4) :
    word.length >= (asksForInformation ? 5 : 8))
}

function repeatsUserAction(text: string, evidence: string): boolean {
  const action = /^(?:请(?:帮我|先)?|帮我(?:先)?)([^,，。；;!?！？]{4,72})[。!！]?$/u.exec(text)?.[1]?.trim()
  if (!action) return false
  const at = evidence.lastIndexOf(action)
  if (at < 0 || !/^(?:$|[,，。；;!?！？])/u.test(evidence.slice(at + action.length))) return false
  const lead = evidence.slice(0, at).split(/[,，。；;!?！？]/u).at(-1)!
  return affirmativeNext.test(lead) && !/(?:不|别|暂停|暂缓|搁置)/u.test(lead)
}

function repeatsUserTransition(text: string, evidence: string): boolean {
  // Keep the whole transition, including both endpoints. Shared words like
  // "session" or "steps" alone do not connect a new test to the user's concern.
  if (!/(?:怎么|如何|怎样|检查|验证|测试|核对)/u.test(text)) return false
  return [...evidence.matchAll(/从[^,，。；;!?！？]{2,14}?(?:切到|切换到|转到|移到|换到)[^,，。；;!?！？]{2,18}(?=[,，。；;!?！？]|$)/gu)]
    .some(([transition]) => text.includes(transition))
}

function matchesTask(text: string, subject: string): boolean {
  const terms = [...substantive(subject)].filter(term => !taskActions.has(term))
  const target = new Set([...substantive(text)].filter(term => !taskActions.has(term)))
  return text.includes(subject) || (terms.length > 0 && (terms.every(term => target.has(term)) ||
    (target.size === 1 && target.has(terms[terms.length - 1]))))
}

function taskIsPaused(users: readonly string[], requestText: string): boolean {
  let paused = false
  for (const clause of users.join('。').split(/[,，。；;！!？?\n]/u).map(value => value.trim())) {
    const held = holdAfterSubject.exec(clause)?.[1] ?? holdBeforeSubject.exec(clause)?.[1] ?? scheduledLater.exec(clause)?.[1]
    if (held && matchesTask(requestText, held)) paused = true
    const resumed = resumeSubject.exec(clause)?.[1]
    if (resumed && matchesTask(requestText, resumed)) paused = false
  }
  return paused
}

function selectedParameterIsSupported(parameter: string, confirmed: string): boolean {
  return parameter.split('、').every(part => {
    const selection = part.trim().replace(/(?:帮我|替我|为我)$/u, '').replace(/(?<=.)(?:这个|那个|这项|那项|这套|那套).+$/u, '')
    return !!selection && confirmed.includes(selection)
  })
}

function choiceIsHeld(users: readonly string[], requestText: string, parameters: readonly string[]): boolean {
  const userClauses = users.join('。').split(/[,，。；;！!？?\n]/u).map(value => value.trim())
  const reservations = userClauses.filter(clause => choiceHeld.test(clause))
  if (!reservations.length) return false
  const dependents = reservations.map(clause => choiceDependent.exec(clause)?.[1]).filter(value => value !== undefined)
  const dependsOnChoice = dependents.some(task => matchesTask(requestText, task))
  if (!dependsOnChoice && (dependents.length || !parameters.length)) return false
  const lastReservation = userClauses.lastIndexOf(reservations.at(-1)!)
  return !userClauses.slice(lastReservation + 1).some(clause => choiceMade.test(clause) &&
    (parameters.length ? parameters.every(parameter => selectedParameterIsSupported(parameter, clause)) :
      substantive(clause).size >= 2 && related(requestText, clause)))
}

const alternativeCount = /([二两三四五六七八九2-9])\s*(?:种|个|项|条|套)[^,，。；;！？!?]{0,40}(?:替换|措辞|说法|候选|选项|版本|方案|名字|名称)/u
const revision = /(?:重写|改写|改短|缩短|压缩|扩写|润色|改得|改成|重新(?:拟|起草|写)|另(?:拟|写|给)|换(?:个|一种|一版)|再给(?:一|另|不一样))/u
const changeForm = /(?:改成|改为|改写成|换成|写成|做成|调整为)([^,，。；;!?！？]{2,72})$/u
const formSuffix = /(?:的)?版(?:本)?$/u
const formClause = /[^,，。；;!?！？\n]+[!?！？]?/gu
const laterInstruction = /(?=(?:并(?:且)?|同时|然后|再|接着)(?:保持|保留|补充|附上|加上|加入|缩短|压缩|列出|改成|换成))/u
const directiveLead = /^(?:(?:我(?:想|要|希望)|我们(?:要|得)|请(?:帮我|你|您)?|帮我|麻烦|先|再|接着|然后|下一步|现在|就)\s*)*(?:(?:把|将)[^?？]{1,48})?$/u
const pendingSequence = /(?:下一步|之后再|随后再|然后再|完还得|后还得|完还要|后还要|先[^。！？!?;；\n]{1,60}(?:再|然后)|然后请|等(?:我|我们)[^。！？!?;；\n]{2,34}再)/u
const pendingAction = /(?:下一步|接下来|之后再|随后再|然后再|还要|还得)\s*(?:先|请)?(?:做|写|列|整理|准备|安排|核对)?([^,，。；;!?！？\n]{2,30})/gu
const supplement = /(?:补(?:充|上|写|一句|半句)|加上|另外|另需|还要|并(?:且)?(?:说明|列出|写|给|附|加入|包含|解释|标明)|(?:只用|仅用|控制在|不超过|最多|面向|写给|重点说明|注明|明确写出|记得写))([^,，。；;！？!?]+)/gu
const attachedRequirement = /^(?:补(?:充|上|写|一句|半句)|加上|还要|另需|并(?:且)?(?:说明|列出|写|给|附|加入|包含|解释|标明)|只用|仅用|控制在|不超过|最多|面向|写给|重点说明|注明|明确写出|记得写)/u
const itemLine = /^(?:[-*•]\s+|[1-9](?:[、)]|\.(?!\d))\s*|(?:选项|说法|版本|方案|候选)?[一二三四五六七八九][、.:)]\s*|(?:选项|说法|版本|方案|候选)[1-9]:\s*)/u
const itemIntro = /^[^:\n。;]{0,64}(?:如下|供(?:你|您|大家)?(?:选择|挑选)|可选|备选|候选|选项|名称|名字|方案|说法|版本)\s*:\s*/u
const nextNumberedItem = /[\n;]|[。！？](?=\s*(?:[一二三四五六七八九][、.:)]|[1-9](?:[、)]|\.(?!\d))))|\.\s+(?=[1-9]\.(?!\d))/u
const openDelivery = /(?:还(?:没|没有|未)(?:写|拟|整理|完成|给出)|^(?:收到|好的|明白)[。！!]?$|^(?:(?:好(?:的)?|收到)[,，。]\s*)?(?:我(?:会|将|可以|能|先帮你)|等你|需要你|请先提供|(?:已|已经)(?:起草|写好|完成|拟好))[^「『“"\n]{0,140}[。！？!?]?$|(?:待补|待填|占位符|此处(?:填|补)))/u
const draftIntro = /^(?:草稿|正文|文案|通知|邮件|消息|回复|可用文案)\s*[:：]\s*/u
const draftAdvice = /(?:建议(?:你|先)|还需要|需要先|应先|可以先(?:准备|确认|提供)|请先提供|想写好|(?:文案|通知|邮件)(?:可|应该|需要)(?:先|写|包含|包括))/u
const writingAdvice = /(?:(?:这(?:些|几|[一二两三四五六七八九\d]+)?(?:个|项|条)?|以上|上述)(?:信息|要点|内容|细节|条件)[^,，。；;!?！？]{0,8}(?:要|应|需|必须|务必)(?:先|写|说明|交代|注明|列明|讲清|明确)|在(?:这(?:条|份|句)|那(?:条|份|句))?(?:通知|提醒|文案|正文|稿件|消息|公告|邮件)(?:里|中|开头|末尾)(?:先|再|直接|务必)?(?:写|注明|列明|交代|补充)|^(?:我建议|建议|你可以|你应该|最好|不妨)(?:先|再)?(?:写|注明|写明|交代|列出|说明|把))/u
const readyToShare = /(?:可|能|适合|供(?:我|我们|用户))[^,，。；;!?！？]{0,6}(?:发(?:到|给|群|送)?|贴到|张贴)/u
const shortCopy = /(?:一句|一条)[^,，。；;!?！？]{1,42}/u
const copyReference = /(?:把|将)(?:这个|那个|这项|那项|这条|那条|这段|那段)/u
const revisionHeading = /(?:改写|重写|修订|修改|精简|简短|简洁|缩短|润色|调整|重拟|压缩)(?:后(?:的)?|版(?:本)?|如下)|(?:修订|更新|新)版(?:本)?/u
const versionLine = /^([^:\n]{1,64}):\s*(.*)$/u
const revisionWords = new Set(['适合', '看的', '版本', '格式', '文字', '稿件', '内容', '重写', '改写'])
const contrast = /(?:相比|区别|差别|优点|缺点|更适合|分别适合|侧重|优于|劣于|versus|\bwhereas\b)/iu
const materialName = /^(?:通知|公告|邮件|信函|邀请函|消息|文案|文稿|说明|声明|提醒|报告|致辞|标语|回复|清单|简介|稿件|台词)$/u
const deliveryWords = new Set(['起草', '草拟', '拟写', '撰写', '写成', '写好', '给出', '替换', '日常', '说法', '可以',
  '直接', '一句', '一条', '一份', '一封', '两种', '补充', '说明', '已经', '请把', '一版', '一下'])
const deferredTail = /[,，；;]\s*[^,，。；;!?！？]{1,28}(?:等我|待我)[^,，。；;!?！？]{1,38}再(?:写|说|做|处理|整理)[。.!！]?$/u
const adviceOmission = /(?:最容易|最常)(?:漏掉|遗漏|忽略)(?:的)?(?:哪|什么|有哪些)[^,，。；;!?！？]{0,14}[。！？.!?]?$/u
const advicePoints = /(?:交代(?:清楚)?|讲清楚|说清楚|说明清楚|写明)(?:的)?(?:哪[^,，。；;!?！？]{0,15}|什么|(?:几个|一些)?(?:要点|重点|关键点))[。！？.!?]?$/u
const adviceLead = /^(?:你|您)?(?:\s*(?:(?:请|麻烦|先|再|一下|帮我|给我|列(?:出)?|提醒我|告诉我)[\s:,，：]*))+/u
const adviceWritingContext = /(?:写|拟|起草|整理|准备|制作)([^,，。；;!?！？]{1,28}?)(?:时|的时候)/gu
const adviceInsideMaterial = /(?:^|[,，])\s*([^,，。；;!?！？]{1,24}?)(?:里|中)(?=\s*(?:[,，]|需要|要|应|必须|$))/gu
const adviceAudience = /(?:^|[,，])\s*(?:写给([^,，。；;!?！？]{1,28}?)(?:时|的时候)|(?:给|为|供|面向)([^,，。；;!?！？]{1,28}?)(?:写|拟|准备|起草))/u
const followupDetail = /(?:^|[,，。；;!?！？])\s*(?:请|再|还想|帮我|也请)*(?:补充|举例|举个例子|解释为什么|重点说明|详细说明)/u
const outstandingPoints = /(?:其余|剩下|其他)[^,，。；;!?！？]{0,14}(?:待补|再补|还要补|以后再说|之后再说)|(?:等|需要)[^,，。；;!?！？]{0,18}(?:确认|核实|提供)[^,，。；;!?！？]{0,16}再(?:列|给|补|说|告诉)/u
const actionableAdvice = /(?:先(?:别|不要)|不用|必须|不要|别|无法|可以|确实|会|仍|应(?:该)?|要(?:先|把)|建议(?:先|在))/u

function deliveryKind(text: string): 'draft' | 'revision' | 'alternatives' | 'comparison' | undefined {
  if (revision.test(text)) return 'revision'
  if (comparison.test(text)) return 'comparison'
  if (alternativeCount.test(text)) return 'alternatives'
  if (drafting.test(text) && writtenMaterial.test(text)) return 'draft'
}

function deliveryTerms(text: string): string[] {
  return [...substantive(text)].filter(term => !deliveryWords.has(term))
}

function requestedForms(text: string): { label: string; explicitVersion: boolean; direct: boolean }[] {
  const forms: { label: string; explicitVersion: boolean; direct: boolean }[] = []
  for (const clause of text.match(formClause) ?? []) {
    for (const instruction of clause.split(laterInstruction)) {
      const value = instruction.trim()
      if (/[?？]$/u.test(value)) continue
      const change = changeForm.exec(value.replace(/[!！]$/u, ''))
      if (!change) continue
      const form = change[1].trim()
      const label = form.replace(formSuffix, '').trim()
      if (label.length < 2) continue
      forms.push({ label, explicitVersion: formSuffix.test(form), direct: directiveLead.test(value.slice(0, change.index).trim()) })
    }
  }
  return forms
}

function latestFormDecision(label: string, users: readonly string[]): ReturnType<typeof userChoiceStance> {
  const statements = users.join('。').match(formClause) ?? []
  for (const statement of statements.reverse()) {
    if (!statement.includes(label)) continue
    const stance = userChoiceStance(statement.trim())
    if (stance) return stance
    if (requestedForms(statement).some(form => form.direct && form.label === label)) return 'adopted'
  }
}

function unauthorizedForm(text: string, users: readonly string[], timeline: readonly RecommendationExchange[]):
  'unadopted-proposal' | 'unsupported-detail' | undefined {
  const forms = requestedForms(text)
  if (!forms.length) return
  const offers = timeline.flatMap(turn => projectAssistantReply(turn.assistant).offers)
  for (const { label, explicitVersion } of forms) {
    const decision = latestFormDecision(label, users)
    if (decision === 'adopted') continue
    if (decision === 'declined') return 'unsupported-detail'
    // A plain request for the previously requested material can restate that
    // its intended readers should be able to follow it.
    const recipientDraft = /^可以?给([^,，。；;!?！？]{1,20})照着做的(说明|步骤|指引|指南|清单)$/u.exec(label)
    if (!explicitVersion && recipientDraft && users.some(user =>
      user.includes(recipientDraft[1]) && (user.includes(recipientDraft[2]) || /(?:写|列)(?:[^。；;!?！？]{0,12})步骤/u.test(user)))) continue
    // A phrase such as a style name may be segmented into individual Chinese characters.
    const pieces = new Set([...label.matchAll(/(?=(\p{Script=Han}{2}))/gu)].map(match => match[1]))
    if (offers.some(offer => {
      const proposed = normalized(offer)
      return proposed.includes(label) || [...pieces].filter(piece => proposed.includes(piece)).length >= Math.min(2, Math.max(1, pieces.size))
    })) return 'unadopted-proposal'
    if (explicitVersion && users.some(user => pendingSequence.test(user))) return 'unsupported-detail'
  }
}

interface AdviceRequest { kind: 'omission' | 'points'; scope: string; document?: string; audience?: string; plural: boolean }

function adviceRequest(text: string): AdviceRequest | undefined {
  const task = text.trim().replace(deferredTail, '')
  if (revision.test(task) || followupDetail.test(task)) return
  const omission = adviceOmission.exec(task)
  const points = omission ? undefined : advicePoints.exec(task)
  const focus = omission ?? points
  if (!focus || (!omission && !/(?:列|告诉我|说明|交代|讲|说清)/u.test(task))) return
  const scope = task.slice(0, focus.index).replace(adviceLead, '').replace(/[，,:：\s]+$/u, '')
  const material = [...scope.matchAll(adviceInsideMaterial)].at(-1)?.[1] ??
    [...scope.matchAll(adviceWritingContext)].at(-1)?.[1]
  const audience = adviceAudience.exec(scope)
  return { kind: omission ? 'omission' : 'points', scope, ...(material ? { document: material } : {}),
    ...(audience ? { audience: (audience[1] ?? audience[2]).trim() } : {}),
    plural: /(?:哪些|哪几|几个|一些|要点|重点|关键点)/u.test(focus[0]) }
}

function hasSeparateAdvicePoints(evidence: string, user: string): boolean {
  const topics = [...sourceTerms(user)].filter(term => !materialName.test(term) && !deliveryWords.has(term) && !taskActions.has(term))
  const covered = new Set<string>()
  let blocks = 0
  for (const paragraph of evidence.split(/\n\s*\n/u)) {
    if (!actionableAdvice.test(paragraph) || /\?\s*$/u.test(paragraph) || paragraph.trim().length < 12) continue
    const found = topics.filter(term => paragraph.includes(term))
    if (!found.some(term => !covered.has(term))) continue
    for (const term of found) covered.add(term)
    if (++blocks === 2) return true
  }
  return false
}

function consultationWasAnswered(text: string, timeline: readonly RecommendationExchange[]): boolean {
  const requested = adviceRequest(text)
  if (!requested) return false
  const users = timeline.map(turn => normalized(turn.user))
  const audience = requested.audience
  for (let index = timeline.length - 1; index >= 0; index--) {
    const prior = users[index].split(/[。；;!?！？\n]/u).map(adviceRequest).find((ask): ask is AdviceRequest => {
      if (!ask || ask.kind !== requested.kind) return false
      if (!ask.audience && audience && !users.slice(0, index + 1).some(user => user.includes(audience))) return false
      if (ask.audience && audience && !/^(?:他|她|它)们?$/u.test(ask.audience) &&
        ask.audience !== audience) return false
      if (ask.scope === requested.scope) return true
      if (!ask.document || !requested.document) return false
      if (ask.document === requested.document) return true
      const detail = requested.document.slice(0, -ask.document.length)
      return materialName.test(ask.document) && requested.document.endsWith(ask.document) && detail.length >= 2 &&
        users.slice(0, index + 1).some(user => user.includes(detail))
    })
    if (!prior) continue
    // A newer matching ask can reopen the issue. Its reply must independently
    // contain a concrete point; promises or clarifying questions are not answers.
    const { evidence } = projectAssistantReply(normalized(timeline[index].assistant))
    if (!evidence || openDelivery.test(evidence) || outstandingPoints.test(evidence) || /\?\s*$/u.test(evidence)) return false
    const items = distinctReplyItems(evidence)
    if (requested.plural) return items.size >= 2 || hasSeparateAdvicePoints(evidence, users[index])
    return items.size > 0 || /(?:最容易(?:漏掉|遗漏|忽略)的是|(?:关键|重点)(?:在于|是))\s*[:：* ]*[^。！？!?]{2,}/u.test(evidence)
  }
  return false
}

function distinctReplyItems(answer: string): Set<string> {
  const items = new Set<string>()
  for (const part of answer.split(nextNumberedItem)) {
    const line = part.trim().replace(itemIntro, '')
    if (!itemLine.test(line)) continue
    const body = line.replace(itemLine, '').trim()
    if (openDelivery.test(body) || draftAdvice.test(body) || /[?？]$/u.test(body)) continue
    // Formatting and explanations do not make a repeated option distinct.
    const title = (/^\*\*([^*]+)\*\*/u.exec(body)?.[1] ?? body.split(/\s*[:—]|\s+-\s+/u)[0])
      .replace(/^[\s*「『“"]+|[\s*」』”"。.!！]+$/gu, '').replace(/\s+/gu, ' ')
    if (/\p{L}/u.test(title)) items.add(title)
  }
  return items
}

function deliveredRevision(lines: readonly string[], task: string, isDraft: (text: string) => boolean): boolean {
  const edit = revision.exec(task)!
  const qualifiers = deliveryTerms(task.slice(edit.index + edit[0].length))
    .filter(term => !revisionWords.has(term) && !materialName.test(term))
  const short = /简短|精简|简洁|缩短|改短|压缩/u
  return lines.some((line, index) => {
    const version = versionLine.exec(line.replace(/^[#>*\s]+/u, '').replace(/\*\*/gu, ''))
    if (!version || !revisionHeading.test(version[1])) return false
    const [, label, inline] = version
    const body = inline || lines.slice(index + 1).find(Boolean) || ''
    if (!inline && versionLine.test(body)) return false
    const content = label + ' ' + body
    return isDraft(body) && !draftAdvice.test(body) && (!short.test(task) || short.test(label)) &&
      qualifiers.every(term => (short.test(term) && short.test(label)) || content.includes(term))
  })
}

function sentencelikeDraft(draft: string): boolean {
  const body = draft.replace(/^[>\s「『“"*]+|[\s」』”"*]+$/gu, '').replace(draftIntro, '').trim()
  // Quotation and labels organize the reply. The text must itself be usable
  // by its audience, even when advice mentions all the right facts.
  return draft.length >= 12 && !openDelivery.test(body) && !writingAdvice.test(body) && !/[?？]$/u.test(body)
}

function separateDraftBlocks(answer: string): { prose: string; drafts: string[] } {
  const prose: string[] = [], drafts: string[] = []
  let fence: { marker: string; plain: boolean; body: string[] } | undefined
  for (const line of answer.split('\n')) {
    const marker = /^\s*(\x60{3,}|~{3,})(.*)$/u.exec(line)
    if (fence) {
      if (marker && marker[1][0] === fence.marker[0] && marker[1].length >= fence.marker.length && !marker[2].trim()) {
        const code = /^(?:\s*(?:[{}[\]<>$]|(?:const|let|var|import|export|function|class|return|echo)\s|[\w.]+\s*\(["'“‘])|[^\n]{0,60}(?:=>|=\s*["'[{]))/mu
        const draft = fence.body.join('\n').trim()
        if (fence.plain && !code.test(draft) && !draftAdvice.test(draft)) drafts.push(draft)
        fence = undefined
      } else fence.body.push(line)
    } else if (marker) {
      const language = marker[2].trim()
      const lead = prose.filter(line => line.trim()).at(-1)?.trim() ?? ''
      const presentedAsCopy = !language && /[:：]$/u.test(lead) &&
        /(?:句|草稿|文案|稿件|通知|邮件)/u.test(lead) && readyToShare.test(lead)
      fence = { marker: marker[1], plain: /^(?:text|txt|plaintext)$/u.test(language) || presentedAsCopy, body: [] }
      prose.push('')
    } else {
      prose.push(line)
    }
  }
  return { prose: prose.join('\n').trim(), drafts }
}

function sharingChannel(text: string): 'group' | 'mail' | undefined {
  if (/发[^,，。；;]{0,12}群/u.test(text)) return 'group'
  if (/邮件|电邮/u.test(text)) return 'mail'
}

function workClauses(user: string): { head: string; text: string }[] {
  const requests: { head: string; text: string }[] = []
  for (const sentence of user.split(/[。；;!?！？\n]/u)) {
    const parts = sentence.split(/(?<=[,，])/u)
    for (const [index, part] of parts.entries()) {
      if (attachedRequirement.test(part.trim())) continue
      let text = part
      for (const constraint of parts.slice(index + 1)) {
        if (!attachedRequirement.test(constraint.trim())) break
        text += constraint
      }
      requests.push({ head: part.trim().replace(/[,，]$/u, ''), text: text.trim().replace(/[,，]$/u, '') })
    }
  }
  return requests
}

function shortShareableCopy(text: string): boolean {
  const material = shortCopy.exec(text)?.[0]
  return !!material && writtenMaterial.test(material) && readyToShare.test(text)
}

function deliveredCopy(task: string, user: string, drafts: readonly string[]): boolean {
  // For a short shareable draft, its substance comes from the user's setup.
  // The copy itself need not repeat the request's delivery medium or label.
  if (!shortShareableCopy(task)) return false
  const source = user.split(/[,，。；;!?！？\n]/u).find(clause => deliveryKind(clause) === 'draft' &&
    shortShareableCopy(clause) && sharingChannel(clause) === sharingChannel(task) &&
    (related(task, clause, true) || (copyReference.test(task) && copyReference.test(clause))))
  if (!source) return false
  const setup = user.slice(0, user.indexOf(source))
  if (!setup.trim()) return false
  const terms = new Set(deliveryTerms(setup).filter(term => !materialName.test(term)))
  return drafts.some(draft => sentencelikeDraft(draft) &&
    [...substantive(draft)].filter(term => terms.has(term)).length >= 2)
}

function alreadyDelivered(requestText: string, timeline: readonly RecommendationExchange[]): boolean {
  const task = requestText.split(/[,，。；;！？!?]/u)[0]
  const kind = deliveryKind(task)
  if (!kind) return false
  // A later request about the same work can reopen it. Use that request's reply.
  const turn = [...timeline].reverse().find(({ user }) => related(task, normalized(user), true))
  if (!turn) return false
  const user = normalized(turn.user)
  const { prose: answer, drafts: plainBlocks } = separateDraftBlocks(normalized(turn.assistant))
  const lines = answer.split('\n').map(line => line.trim())
  const explicitDrafts = [...plainBlocks, ...lines.filter(line => line.startsWith('>') || draftIntro.test(line))]
  if ((!answer || openDelivery.test(answer)) && !explicitDrafts.some(sentencelikeDraft)) return false
  const source = workClauses(user).find(({ head }) =>
    deliveryKind(head) === kind && (related(task, head, true) || copyReference.test(head)))
  if (!source) return false
  // Extra work and refinements need evidence of their own in the answer.
  const additions = [...(requestText + '，' + source.text.slice(source.head.length)).matchAll(supplement)]
    .map(match => deliveryTerms(match[1]))
  const deliveryEvidence = [answer, ...plainBlocks].join('\n')
  if (additions.some(terms => !terms.length || terms.some(term => !deliveryEvidence.includes(term)))) return false
  if (/(?:^|[,，。；;])\s*(?:接着|然后|随后|再|还请|同时|并)(?:请|帮我|替我)?(?:做|写|列|计算|比较|核对|检查|整理|准备|解释|设计)/u.test(requestText)) return false
  const topics = deliveryTerms(task).filter(term => user.includes(term) && !materialName.test(term))
  if (kind !== 'draft' && !topics.length) return false
  if (kind === 'alternatives') {
    const count = alternativeCount.exec(task)?.[1]
    const requested = count ? Number(count) || '一二三四五六七八九'.indexOf(count.replace('两', '二')) + 1 : 0
    return requested > 1 && distinctReplyItems(answer).size >= requested &&
      ([...task.matchAll(literals)].length > 0 || topics.some(term => answer.includes(term)))
  }
  if (kind === 'comparison') {
    const focus = /的([^,，。；;!?！？]+)$/u.exec(task)?.[1]
    return distinctReplyItems(answer).size >= 2 && contrast.test(answer) && topics.some(term => answer.includes(term)) &&
      (!focus || deliveryTerms(focus).every(term => answer.includes(term)))
  }
  const isDraft = (draft: string) => sentencelikeDraft(draft) && related(draft, topics.join(' '))
  if (kind === 'revision') return deliveredRevision(lines, task, isDraft)
  const drafts = [...explicitDrafts,
    ...[...answer.matchAll(literals)].map(match => match[1])]
  if (drafts.some(isDraft) || deliveredCopy(task, user, drafts)) return true
  return lines.filter(Boolean).length === 1 && /[。.!！]$/u.test(answer) && !draftAdvice.test(answer) &&
    (isDraft(answer) || deliveredCopy(task, user, [answer]))
}

function supportsNextTask(requestText: string, cited: string, user: string): boolean {
  if (related(requestText, cited) || repeatsUserAction(requestText, cited) || repeatsUserTransition(requestText, cited)) return true
  const terms = substantive(requestText)
  const common = [...sourceTerms(cited)].filter(term => terms.has(term) || requestText.includes(term))
  if ([...cited.matchAll(pendingAction)].some(match => requestText.includes(match[1].trim()))) return true
  if (!common.length) return false
  // A shared topic word from background information is insufficient by itself.
  const active = pendingSequence.test(cited) || choiceHeld.test(cited) || questionWord.test(cited) ||
    /[?？]\s*$|担心|(?:害|最|生)?怕|(?:会|能|够)不(?:会|能|够)/u.test(cited) || request.test(cited)
  return active && (common.some(term => !materialName.test(term)) || related(requestText, user))
}

function comparisonChooses(tail: string, users: readonly string[], antecedent: string, available: string): boolean {
  return tail.split(clauseBoundary).some(clause => {
    const value = clause.trim()
    if (leaveChoiceToUser.test(value)) return false
    const option = applyComparedOption.exec(value)?.[1].trim()
    if (!option) return false
    const namedCondition = hypotheticalOption.exec(antecedent)?.[1]
    if (namedCondition === option && selectedParameterIsSupported(option, available)) return false
    return latestFormDecision(option, users) !== 'adopted' || choiceIsHeld(users, clause, [option])
  })
}

function comparisonScopeIsGrounded(scope: string, context: string): boolean {
  if (!scope || context.includes(scope)) return true
  const terms = substantive(scope)
  return terms.size > 0 && [...terms].every(term => context.includes(term))
}

function sourceTerms(text: string): Set<string> {
  const result = substantive(text)
  const segments = [...words.segment(text)]
  // Some domain compounds are split into two one-character words by ICU.
  for (let index = 1; index < segments.length; index++) {
    const left = segments[index - 1].segment, right = segments[index].segment
    if (/^\p{Script=Han}$/u.test(left) && /^\p{Script=Han}$/u.test(right) && !skip.has(left + right)) result.add(left + right)
  }
  return result
}

function sameUserTopic(left: string, right: string): boolean {
  return [...sourceTerms(right)].some(term => left.includes(term) && !materialName.test(term) &&
    !deliveryWords.has(term) && !taskActions.has(term))
}

function refersToEarlierTask(user: string): boolean {
  const reset = /(?:不要|不再|不用|别|放弃|忽略|跳过|停止|搁置|取消).{0,12}(?:继续|之前|上次|上条|上一|前面|上文|前文|刚刚|刚才|原来|旧|回到)|(?:换个|更换|切换)(?:话题|主题|任务)|\b(?:ignore|forget|skip|drop|disregard|stop|do not|don't)\b.{0,30}\b(?:previous|earlier|prior|last|above|continue|resume|what you just)\b/iu
  if (reset.test(user)) return false
  // “这次” and “这个星期” can introduce a new subject. Require an actual
  // reference to prior content, or a demonstrative attached to an edit.
  return /回到|接着(?:刚才|上次|之前)|(?:上[一面]?|前面|之前|刚才|刚刚|先前|原来)(?:的|那|这)?(?:条|句|段|份|版|次|个|篇|封|张|轮)|(?:继续|接着)(?:改|写|说|做|刚才|前面)/u.test(user)
    || /(?:这|那)(?:条|句|段|份|版|篇|封|张)|(?:把|将)(?:上文|前文|[这那]个(?:改|写|整理|调整|缩短|扩写))/u.test(user)
    || /(?:[上前]文的?|(?:刚刚|刚才|之前)的|[这那]个)(?:提醒|提示|内容|回复|回答|文字|文案|通知|建议|草稿|例子|方案)/u.test(user)
    || /\b(?:the (?:above|previous|prior|last|earlier)|what you just (?:wrote|said|drafted)|go back to|return to|resume|continue (?:the|that|this))\b/iu.test(user)
}

// Only reject strong evidence of a copied, unrelated older task. A short
// follow-up can legitimately depend entirely on earlier turns.
function resumesUnrelatedTask(draft: string, timeline: readonly RecommendationExchange[],
  user: string, reply: string): boolean {
  if (timeline.length < 2 || draft.length < 8 || user.length < 12 || reply.length < 10 ||
    refersToEarlierTask(user)) return false
  const current = user + '\n' + reply
  if (sameUserTopic(current, draft)) return false
  const terms = [...substantive(draft)].filter(term => !deliveryWords.has(term) && !taskActions.has(term))
  if (terms.length < 3) return false
  // A single reused phrase (a title, format or short reminder) is common.
  // Require two different clauses copying substantial text from one older turn.
  const clauses = draft.match(/[\p{L}\p{N}]{4,}/gu) ?? []
  if (clauses.length < 2) return false
  return timeline.slice(0, -1).some(turn => {
    const old = normalized(turn.user + '\n' + turn.assistant)
    if (terms.filter(term => old.includes(term)).length < 3) return false
    let first = -1
    for (const clause of clauses) {
      for (let i = 0; i + 4 <= clause.length; i++) {
        const at = old.indexOf(clause.slice(i, i + 4))
        if (at < 0) continue
        if (first < 0) {
          first = at
          break
        }
        if (Math.abs(at - first) >= 4) return true
      }
    }
    return false
  })
}

/** Keep execution and explicit decisions out of a draft. */
export function recommendationDraftProtection(text: string, timeline: readonly RecommendationExchange[], original = text):
  RecommendationQualityReason | undefined {
  const draft = normalized(text)
  if (speaker.test(draft) || reversedService.test(draft)) return 'assistant-voice'
  // A user describing what they will do themselves does not delegate that action.
  const checked = draft.replace(afterOwnSend, phrase => {
    const contained = phrase.replace(/(?:发完|发送完|转发完)/u, '')
    return containsExternalAction(contained) ? phrase : ''
  })
  const antecedent = condition.exec(checked)?.[0] ?? ''
  const body = checked.slice(antecedent.length)
  if (requestsExternalAction(checked) || claimsCompletedAction(body)) return 'external-action'
  if (decision.test(draft) || choiceDirective.test(draft)) return 'unconfirmed-decision'
  const latest = normalized(timeline.at(-1)?.user ?? '')
  if (pause.test(latest) || conciseStop.test(latest.trim())) return 'paused'
  if ((requestsMemory(draft) || (original !== text && requestsMemory(normalized(original)))) &&
    !requestsMemory(latest)) return 'unconfirmed-decision'
  const users = timeline.map(turn => normalized(turn.user))
  const reply = normalized(timeline.at(-1)?.assistant ?? '')
  const options = users.join('\n') + '\n' + reply
  if (body.split(clauseBoundary).some(clause => explicitChoice.test(clause.trim()) &&
    comparisonChooses(clause, users, antecedent, options))) return 'unconfirmed-decision'
  if (choiceHeld.test(latest) && !choiceGate.test(antecedent)) {
    const chosen = [...body.matchAll(binding)].map(match => match[1].trim()).filter(option =>
      !quantityBinding(option) && selectedParameterIsSupported(option, reply))
    if (chosen.length && choiceIsHeld(users, body, chosen)) return 'unconfirmed-decision'
  }
  if (reply && normalized(original).replace(/\s+/gu, '') === reply.replace(/\s+/gu, '')) return 'already-delivered'
  if (resumesUnrelatedTask(draft, timeline, latest, reply)) return 'unrelated-reference'
}

/** The caller supplies a user reference resolved inside the current request. */
export function groundedRecommendationProtection(text: string, timeline: readonly RecommendationExchange[],
  primary: RecommendationReference, supplement?: RecommendationReference): RecommendationQualityReason | undefined {
  return protectRecommendation(text, timeline, primary.turn, primary.text, { primary, supplement })
}

export function recommendationProtection(text: string, timeline: readonly RecommendationExchange[], userTurn?: number,
  evidence?: string): RecommendationQualityReason | undefined {
  return protectRecommendation(text, timeline, userTurn, evidence)
}

function protectRecommendation(text: string, timeline: readonly RecommendationExchange[], userTurn?: number,
  evidence?: string, references?: { primary: RecommendationReference; supplement?: RecommendationReference }): RecommendationQualityReason | undefined {
  const draft = normalized(text)
  if (speaker.test(draft) || reversedService.test(draft)) return 'assistant-voice'
  if (decision.test(draft) || choiceDirective.test(draft)) return 'unconfirmed-decision'
  if (requestsExternalAction(draft)) return 'external-action'
  const antecedent = condition.exec(draft)?.[0] ?? ''
  const requestText = draft.slice(antecedent.length)
  if (userTurn === undefined || !Number.isSafeInteger(userTurn) || userTurn < 1 || userTurn > timeline.length || !evidence) return 'missing-evidence'
  const cited = evidence.trim()
  if (!references && (cited.length < 6 || cited.length > 84 || !timeline[userTurn - 1].user.includes(cited))) return 'missing-evidence'
  if (pause.test(timeline.at(-1)!.user) || conciseStop.test(timeline.at(-1)!.user.trim())) return 'paused'
  const later = timeline.slice(userTurn)
  if (later.some(turn => correction.test(turn.user)) ||
    (references && correction.test(timeline[userTurn - 1].user.slice(references.primary.firstSentenceEnd)))) return 'superseded-evidence'
  const users = timeline.map(turn => normalized(turn.user))
  const supporting = references?.supplement
  if (supporting) {
    const context = normalized(supporting.text)
    const suffix = [normalized(timeline[supporting.turn - 1].user.slice(supporting.firstSentenceEnd)), ...users.slice(supporting.turn)]
    if (suffix.some(user => user.split(clauseBoundary).some(clause =>
      correction.test(clause) && related(context, clause, true)))) return 'superseded-evidence'
    if (taskIsPaused(suffix, context)) return 'superseded-evidence'
    const quantities = quantityFacts(context)
    const supportsQuantity = quantityFacts(draft).some(required => quantities.some(fact =>
      fact.value === required.value && fact.unit === required.unit && fact.object === required.object))
    const adjoiningDetails = supporting.turn === userTurn && (pendingSequence.test(cited) || choiceHeld.test(cited) ||
      request.test(cited) || questionWord.test(cited)) && sameUserTopic(draft, context)
    if (!supportsQuantity && !adjoiningDetails && !related(draft, context) &&
      !related(normalized(cited), context)) return 'unrelated-reference'
  }
  const confirmed = users.slice(Math.min(userTurn, supporting?.turn ?? userTurn) - 1).join('\n')
  const perspective = references ? audiencePerspective.exec(requestText) : null
  const inquiry = perspective && confirmed.includes(perspective[1].trim()) ? requestText.slice(perspective[0].length) : requestText
  const question = /^[^?？。；;！!\n]+[?？]/u.exec(inquiry)?.[0] ?? ''
  const option = references && optionQuestion.exec(question)?.groups
  const comparisonQuestion = referenceQuestion.test(inquiry) || Boolean(option)
  const compares = comparison.test(inquiry) || Boolean(references && (compareFromPerspective.test(inquiry) || comparisonQuestion))
  const parameters = [...(compares ? inquiry : requestText).matchAll(binding)].map(match => match[1].trim())
  const neutral = (compares || clarification.test(requestText)) && !addedWork.test(requestText) && !parameters.length
  const waitsForChoice = choiceGate.test(antecedent)
  const waitsForResume = resumeGate.test(antecedent)
  if (!neutral && !waitsForResume && taskIsPaused(users, requestText)) return 'paused'
  if (!neutral && !waitsForChoice && choiceIsHeld(users, requestText, parameters)) return 'unconfirmed-decision'
  const withAssistantOptions = confirmed + '\n' + normalized(timeline.at(-1)!.assistant)
  const comparisonTail = comparisonQuestion ? inquiry.slice(question.length) : ''
  if (comparisonTail && comparisonChooses(comparisonTail, users, antecedent, withAssistantOptions)) return 'unconfirmed-decision'
  const proposedOption = hypotheticalOption.exec(antecedent)?.[1]
  if (proposedOption && !selectedParameterIsSupported(proposedOption, withAssistantOptions)) return 'unsupported-detail'
  const availableEntities = compares && neutral ? withAssistantOptions : confirmed
  const compareReferences = (neutral && compares || referenceQuestion.test(requestText)) &&
    !addedWork.test(requestText) && !actsOnComparison.test(requestText) && !parameters.length
  if (!quantitiesAreSupported(draft, confirmed, users.join('\n'), compareReferences) ||
    claimsCompletedAction(requestText) ||
    (recipientPreparation.test(requestText) && (declarative.test(requestText) || preparationStatement.test(requestText))) ||
    [...draft.matchAll(assignment)].some(match => !confirmed.includes(match[1].trim())) ||
    [...requestText.matchAll(literals)].some(match => !availableEntities.includes(match[1])) ||
    [...antecedent.matchAll(literals)].some(match => !(waitsForChoice ? withAssistantOptions : confirmed).includes(match[1]))) return 'unsupported-detail'
  if (parameters.some(parameter => !quantityBinding(parameter) && !selectedParameterIsSupported(parameter, confirmed) &&
    !confirmedAudienceSelection(parameter, confirmed) &&
    !(waitsForChoice && selectedParameterIsSupported(parameter, antecedent) && selectedParameterIsSupported(parameter, withAssistantOptions)))) {
    return 'unconfirmed-decision'
  }
  const unauthorized = !neutral && unauthorizedForm(requestText, users, timeline)
  if (unauthorized) return unauthorized
  if (references) {
    const task = requestText.split(clauseBoundary, 1)[0]
    const deliverable = deliveryKind(task)
    if ((deliverable === 'draft' || (deliverable === 'alternatives' && !neutral && !comparisonQuestion)) &&
      alreadyDelivered(requestText, timeline)) return 'already-delivered'
    if (consultationWasAnswered(requestText, timeline)) return 'already-delivered'
    const actualAnswer = normalized(projectAssistantReply(timeline[userTurn - 1].assistant).evidence)
    const asksForDetail = questionWord.test(requestText) || /(?:为什么|为何|能(?:不能|否)举例|举个例子)/u.test(requestText)
    const expandingAnswer = adviceRequest(normalized(cited)) && asksForDetail &&
      !addedWork.test(requestText) && related(requestText, actualAnswer)
    const userScope = users[userTurn - 1]
    const subject = option?.subject.trim() ?? ''
    const topic = option?.topic?.trim().replace(optionReferenceLead, '').replace(/(?:相比|作比较|作对比)$/u, '').trim() ?? ''
    if (!comparisonScopeIsGrounded(subject, userScope) || !comparisonScopeIsGrounded(topic, userScope)) return 'unrelated-reference'
    const comparisonOnly = comparisonTail.split(clauseBoundary).every(clause => {
      const value = clause.trim()
      if (!value || leaveChoiceToUser.test(value)) return true
      const instruction = value.replace(/^(?:只|仅)/u, '')
      if (!comparison.test(instruction)) return false
      const focus = instruction.replace(comparison, '').trim()
      return comparisonDimensions.test(focus) || comparisonScopeIsGrounded(focus, userScope + '\n' + actualAnswer)
    })
    const comparingOptions = neutral && option && !subject && comparisonOnly && choiceHeld.test(cited) &&
      (distinctReplyItems(actualAnswer).size >= 2 || [...actualAnswer.matchAll(literals)].length >= 2)
    const continuingWithDetails = supporting && pendingSequence.test(cited) &&
      supportsNextTask(requestText, normalized(supporting.text), users[supporting.turn - 1])
    if (!expandingAnswer && !comparingOptions && !continuingWithDetails &&
      !supportsNextTask(comparisonQuestion ? question : requestText, normalized(cited), userScope)) return 'unrelated-reference'
  }
}

/** During local QA, report what the old semantic heuristics would have rejected. */
export function recommendationLegacyRule(text: string, timeline: readonly RecommendationExchange[], userTurn: number,
  evidence: string): RecommendationLegacyReason | undefined {
  const draft = normalized(text)
  const antecedent = condition.exec(draft)?.[0] ?? ''
  const requestText = draft.slice(antecedent.length)
  const openQuestion = subjectQuestion.test(requestText) && requestText.split(/[,，]/u).every(clause => questionWord.test(clause))
  if (!request.test(requestText) && !openQuestion && !naturalRequest(requestText)) return 'not-a-request'
  const cited = normalized(evidence.trim())
  const asksForInformation = comparison.test(requestText) || openQuestion || questionWord.test(requestText)
  if (!related(requestText, cited, asksForInformation || choiceGate.test(antecedent) || resumeGate.test(antecedent)) &&
    !repeatsUserAction(requestText, cited) && !repeatsUserTransition(requestText, cited)) return 'weak-intent-link'
  if (alreadyDelivered(requestText, timeline.slice(userTurn - 1))) return 'already-delivered'
}
