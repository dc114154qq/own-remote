package main

import (
	"errors"
	"golang.org/x/sys/windows"
	"os/exec"
	"syscall"
	"unsafe"
)

var (
	wts          = windows.NewLazySystemDLL("wtsapi32.dll")
	querySession = wts.NewProc("WTSQuerySessionInformationW")
	freeSession  = wts.NewProc("WTSFreeMemory")
)

func consoleWaitingForLogon() bool {
	session := windows.WTSGetActiveConsoleSessionId()
	if session == 0 || session == ^uint32(0) {
		return false
	}
	var user *uint16
	var bytes uint32
	result, _, _ := querySession.Call(0, uintptr(session), 5,
		uintptr(unsafe.Pointer(&user)), uintptr(unsafe.Pointer(&bytes)))
	if result == 0 || user == nil {
		return false
	}
	defer freeSession.Call(uintptr(unsafe.Pointer(user)))
	return bytes >= 2 && *user == 0
}

func decryptProfile(data []byte) ([]byte, error) {
	if len(data) == 0 {
		return nil, errors.New("empty Windows profile")
	}
	input := windows.DataBlob{Size: uint32(len(data)), Data: &data[0]}
	var output windows.DataBlob
	if err := windows.CryptUnprotectData(&input, nil, nil, 0, nil, 1, &output); err != nil {
		return nil, err
	}
	defer windows.LocalFree(windows.Handle(uintptr(unsafe.Pointer(output.Data))))
	raw := unsafe.Slice(output.Data, output.Size)
	defer clear(raw)
	if len(raw) > maxProfile {
		return nil, errors.New("Windows profile too large")
	}
	return append([]byte(nil), raw...), nil
}

func hideProcess(command *exec.Cmd) {
	command.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: 0x08000000}
}
