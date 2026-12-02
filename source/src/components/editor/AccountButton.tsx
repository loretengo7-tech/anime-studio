'use client'
/** Top-right account chip: avatar + name + rank, opens the account window. */
import { useEffect } from 'react'
import { UserRound } from 'lucide-react'
import { useAccount, initAccount, planLabel } from '@/lib/account/account'
import { t } from '@/lib/i18n'

export function AccountButton({ onOpen }: { onOpen: () => void }) {
  const session = useAccount(s => s.session)
  const plan = useAccount(s => s.plan)
  useEffect(() => { initAccount() }, [])
  const email = session?.user.email ?? ''
  const name = (session?.user.user_metadata?.display_name as string | undefined) || email.split('@')[0]
  return (
    <button className="gbtn h-[24px] px-2 text-[12px] mr-1.5 flex items-center gap-1.5" onClick={onOpen} title={session ? email : t('Sign in')}>
      <span className="w-[18px] h-[18px] rounded-full bg-violet-500/30 text-violet-100 flex items-center justify-center text-[10px] font-bold">
        {session ? name.slice(0, 1).toUpperCase() : <UserRound size={11} />}
      </span>
      {session ? <span className="max-w-[110px] truncate">{name}{plan ? <span className="text-violet-300"> · {planLabel(plan).split(' —')[0]}</span> : null}</span> : t('Sign in')}
    </button>
  )
}
